import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  reconcileScannedVoiceRows,
  type ReconcileRoundLike,
} from "../lib/review-convergence-approvals";
import {
  DEFECT_IDENTITY_GATE_ENV,
  DEFECT_IDENTITY_GATE_EXPIRES_ENV,
  DEFECT_IDENTITY_SHADOW_LOG_ENV,
  SPEED_TRIAL_ENV,
  SPEED_TRIAL_EXPIRES_ENV,
  applyReviewRound,
  createDefectTrackingState,
  evaluateDefectIdentityGate,
  isDefectIdentityGateEnabled,
  resetDefectProgress,
  resolveDefectIdentityGatePolicy,
  summarizeDefectTracking,
  type DefectIdentityEvaluation,
} from "../lib/review-defect-identity";

const H1 = "1".repeat(40);
const H2 = "2".repeat(40);
const H3 = "3".repeat(40);
const H4 = "4".repeat(40);
const T1 = "a".repeat(40);
const T2 = "b".repeat(40);
const T3 = "c".repeat(40);
const T4 = "d".repeat(40);
const NOW_MS = Date.parse("2026-12-19T12:00:00Z");
const FUTURE_ISO = "2026-12-20T12:00:00Z";
const PAST_ISO = "2026-12-19T11:59:59Z";
const EXACT_NOW_ISO = "2026-12-19T12:00:00Z";

describe("review-defect-identity: five core invariants", () => {
  test("property 1 (negative false-merge): distinct same-location CRITICAL defects never collapse", () => {
    let state = createDefectTrackingState();
    state = applyReviewRound(state, {
      round_number: 1,
      branch: "feat/validator",
      head_sha: H1,
      tree_sha: T1,
      findings: [
        {
          path: "src/validator.ts",
          line: 105,
          category: "security",
          severity: "CRITICAL",
          status: "open",
          summary: "Unquoted expression bypasses sanitizer",
        },
        {
          path: "src/validator.ts",
          line: 105,
          category: "security",
          severity: "CRITICAL",
          status: "open",
          summary: "Missing cookie attribute boundary check",
        },
      ],
    });
    const s1 = summarizeDefectTracking(state);
    expect(s1.total_defects).toBe(2);
    expect(s1.open_ids).toHaveLength(2);
    expect(s1.unresolved_critical_ids).toHaveLength(2);
    expect(new Set(s1.unresolved_critical_ids).size).toBe(2);

    // Closing the first CRITICAL at line 105 must never clear the second CRITICAL at line 105.
    state = applyReviewRound(state, {
      round_number: 2,
      branch: "feat/validator",
      head_sha: H2,
      tree_sha: T2,
      findings: [
        {
          path: "src/validator.ts",
          line: 105,
          category: "security",
          severity: "CRITICAL",
          status: "verified_closed",
          summary: "Unquoted expression bypasses sanitizer",
        },
        {
          path: "src/validator.ts",
          line: 105,
          category: "security",
          severity: "CRITICAL",
          status: "open",
          summary: "Missing cookie attribute boundary check",
        },
      ],
    });
    const s2 = summarizeDefectTracking(state);
    expect(s2.verified_closed_ids).toHaveLength(1);
    expect(s2.unresolved_critical_ids).toHaveLength(1);
    expect(s2.open_ids).toEqual(s2.unresolved_critical_ids);

    // Distinct explicit root_cause_ids at identical path/line/summary also stay distinct.
    let explicitState = createDefectTrackingState();
    explicitState = applyReviewRound(explicitState, {
      round_number: 1,
      head_sha: H1,
      tree_sha: T1,
      findings: [
        { root_cause_id: "rc_sql_param", path: "src/auth.ts", line: 42, severity: "critical", status: "open", summary: "Auth failure" },
        { root_cause_id: "rc_mac_timing", path: "src/auth.ts", line: 42, severity: "critical", status: "open", summary: "Auth failure" },
        { path: "src/auth.ts", line: 42, severity: "critical", status: "open" },
        { path: "src/auth.ts", line: 42, severity: "critical", status: "open" },
      ],
    });
    const expSum = summarizeDefectTracking(explicitState);
    expect(expSum.total_defects).toBe(4);
    expect(expSum.unresolved_critical_ids).toHaveLength(4);
  });

  test("property 2: continuing defect survives line shifts, chained file renames, rebases, and branch transitions", () => {
    let state = createDefectTrackingState();
    state = applyReviewRound(state, {
      round_number: 1,
      branch: "feat/attempt-1",
      head_sha: H1,
      tree_sha: T1,
      findings: [
        {
          path: "src/validator.ts",
          line: 105,
          category: "security",
          severity: "critical",
          status: "open",
          summary: "Unquoted expression bypasses sanitizer",
        },
      ],
    });
    const [originalId] = summarizeDefectTracking(state).open_ids;
    expect(originalId).toBeTruthy();

    // Line shift (+80 lines), file rename, rebase onto new commit/tree, and branch transition.
    state = applyReviewRound(state, {
      round_number: 2,
      branch: "feat/attempt-2",
      head_sha: H2,
      tree_sha: T2,
      file_renames: { "src/validator.ts": "src/sanitizers/validator.ts" },
      findings: [
        {
          path: "src/sanitizers/validator.ts",
          line: 185,
          category: "security",
          severity: "critical",
          status: "open",
          summary: "Unquoted expression bypasses sanitizer",
        },
      ],
    });

    // Second chained rename via per-finding previous_path + alias rename.
    state = applyReviewRound(state, {
      round_number: 3,
      branch: "feat/attempt-3",
      head_sha: H3,
      tree_sha: T3,
      findings: [
        {
          path: "src/core/validator.ts",
          previous_path: "src/sanitizers/validator.ts",
          line: 210,
          category: "security",
          severity: "critical",
          status: "open",
          summary: "Unquoted expression bypasses sanitizer",
        },
      ],
    });

    const summary = summarizeDefectTracking(state);
    expect(summary.total_defects).toBe(1);
    expect(summary.open_ids).toEqual([originalId!]);
    expect(summary.never_resolved_ids).toEqual([originalId!]);
    const rec = state.defects[originalId!]!;
    expect(rec.origin_path).toBe("src/validator.ts");
    expect(rec.current_path).toBe("src/core/validator.ts");
    expect(rec.current_line).toBe(210);
    expect(rec.first_seen_round).toBe(1);
    expect(rec.last_seen_round).toBe(3);
    expect(rec.seen_branches).toEqual(["feat/attempt-1", "feat/attempt-2", "feat/attempt-3"]);
    expect(rec.seen_heads).toEqual([H1, H2, H3]);

    // Rename back to origin and cyclic rename maps remain safe and deterministic.
    const cyclic = applyReviewRound(state, {
      round_number: 4,
      branch: "feat/attempt-3",
      head_sha: H4,
      tree_sha: T4,
      file_renames: { "src/core/validator.ts": "src/validator.ts", "src/x.ts": "src/y.ts", "src/y.ts": "src/x.ts" },
      findings: [
        {
          path: "src/validator.ts",
          line: 120,
          category: "security",
          severity: "critical",
          status: "verified_closed",
          summary: "Unquoted expression bypasses sanitizer",
        },
      ],
    });
    expect(summarizeDefectTracking(cyclic).verified_closed_ids).toEqual([originalId!]);

    // Explicit alias/fingerprint continuation survives complete summary rephrasing across branches.
    let fpState = applyReviewRound(createDefectTrackingState(), {
      round_number: 1,
      branch: "feat/old-name",
      head_sha: H1,
      tree_sha: T1,
      findings: [{ defect_fingerprint: "auth-nonce-reuse", root_cause_id: "rc_old_nonce", path: "src/a.ts", line: 10, severity: "critical", status: "open", summary: "Nonce reused" }],
    });
    fpState = applyReviewRound(fpState, {
      round_number: 2,
      branch: "feat/new-name",
      head_sha: H2,
      tree_sha: T2,
      findings: [{ renamed_from: "rc_old_nonce", root_cause_id: "rc_new_nonce", path: "src/crypto/nonce.ts", line: 99, severity: "critical", status: "open", summary: "Rephrased nonce replay issue" }],
    });
    fpState = applyReviewRound(fpState, {
      round_number: 3,
      branch: "feat/final-name",
      head_sha: H3,
      tree_sha: T3,
      findings: [{ defect_fingerprint: "auth-nonce-reuse", path: "src/crypto/nonce.ts", line: 120, severity: "critical", status: "open" }],
    });
    expect(summarizeDefectTracking(fpState).total_defects).toBe(1);
    expect(fpState.defects["rc_old_nonce"]!.seen_branches).toEqual(["feat/old-name", "feat/new-name", "feat/final-name"]);
    expect(fpState.defects["rc_old_nonce"]!.aliases).toContain("fp:auth-nonce-reuse");
  });

  test("property 3: fix-induced regression cascades stay visibly linked across blocks and branch transitions", () => {
    let state = createDefectTrackingState();
    // Pass 1 on branch v1: initial critical defect at src/outcome.ts:697.
    state = applyReviewRound(state, {
      round_number: 1,
      branch: "feat/outcome-v1",
      head_sha: H1,
      tree_sha: T1,
      findings: [
        {
          root_cause_id: "rc_outcome_short_circuit",
          path: "src/outcome.ts",
          line: 697,
          category: "cross-cutting",
          severity: "critical",
          status: "open",
          summary: "Outcome helper short-circuits before authoritative status check",
        },
      ],
    });

    // Pass 2 on branch v1: fix closes D1, introducing D2 at exact same line 697 (unannotated parent inferred from same-file closure).
    state = applyReviewRound(state, {
      round_number: 2,
      branch: "feat/outcome-v1",
      head_sha: H2,
      tree_sha: T2,
      findings: [
        {
          root_cause_id: "rc_outcome_short_circuit",
          path: "src/outcome.ts",
          line: 697,
          severity: "critical",
          status: "verified_closed",
        },
        {
          root_cause_id: "rc_outcome_fail_open_patch",
          path: "src/outcome.ts",
          line: 697,
          category: "cross-cutting",
          severity: "critical",
          status: "new_regression",
          is_regression: true,
          summary: "Patch fallback turns rejected outcome into pass",
        },
      ],
    });

    // Pass 3 after branch transition to v2: fix closes D2, introducing D3 at line 705 explicitly linked to D2.
    state = applyReviewRound(state, {
      round_number: 3,
      branch: "feat/outcome-v2",
      head_sha: H3,
      tree_sha: T3,
      findings: [
        {
          root_cause_id: "rc_outcome_fail_open_patch",
          path: "src/outcome.ts",
          line: 697,
          severity: "critical",
          status: "verified_closed",
        },
        {
          root_cause_id: "rc_outcome_guard_omits_false",
          path: "src/outcome.ts",
          line: 705,
          category: "cross-cutting",
          severity: "critical",
          status: "new_regression",
          is_regression: true,
          caused_by_defect_id: "rc_outcome_fail_open_patch",
          summary: "Guard omits explicit false check",
        },
      ],
    });

    const summary = summarizeDefectTracking(state);
    expect(summary.total_defects).toBe(3);
    expect(summary.verified_closed_ids).toEqual(["rc_outcome_fail_open_patch", "rc_outcome_short_circuit"]);
    expect(summary.open_regression_ids).toEqual(["rc_outcome_guard_omits_false"]);
    expect(summary.regression_cascades).toEqual([
      {
        root_defect_id: "rc_outcome_short_circuit",
        chain_ids: ["rc_outcome_short_circuit", "rc_outcome_fail_open_patch", "rc_outcome_guard_omits_false"],
        open_ids: ["rc_outcome_guard_omits_false"],
        depth: 2,
      },
    ]);
    expect(state.defects["rc_outcome_guard_omits_false"]!.cascade_depth).toBe(2);
    expect(state.defects["rc_outcome_guard_omits_false"]!.cascade_root_id).toBe("rc_outcome_short_circuit");

    // Even pruning closed records on reset retains closed cascade ancestors while D3 stays open.
    const resetPruned = resetDefectProgress(state, { resetAtUtc: EXACT_NOW_ISO, pruneClosed: true });
    expect(summarizeDefectTracking(resetPruned).regression_cascades).toEqual(summary.regression_cascades);

    // Explicit causal child without root_cause_id never collapses into its parent even with identical summary.
    let childState = applyReviewRound(createDefectTrackingState(), {
      round_number: 1,
      head_sha: H1,
      tree_sha: T1,
      findings: [{ path: "src/calc.ts", line: 10, severity: "high", status: "open", summary: "Boundary error" }],
    });
    const parentId = summarizeDefectTracking(childState).open_ids[0]!;
    childState = applyReviewRound(childState, {
      round_number: 2,
      head_sha: H2,
      tree_sha: T2,
      findings: [
        { defect_id: parentId, path: "src/calc.ts", line: 10, severity: "high", status: "verified_closed" },
        { path: "src/calc.ts", line: 10, severity: "high", status: "new_regression", caused_by_defect_id: parentId, summary: "Boundary error" },
      ],
    });
    expect(summarizeDefectTracking(childState).total_defects).toBe(2);
    expect(summarizeDefectTracking(childState).open_regression_ids).toHaveLength(1);
  });

  test("property 4: reopened vs never-resolved stay strictly distinct", () => {
    let state = createDefectTrackingState();
    state = applyReviewRound(state, {
      round_number: 1,
      head_sha: H1,
      tree_sha: T1,
      findings: [
        { root_cause_id: "rc_persistent", path: "src/a.ts", line: 10, severity: "high", status: "open" },
        { root_cause_id: "rc_flaky_fix", path: "src/b.ts", line: 20, severity: "high", status: "open" },
      ],
    });

    // In-pass action="fixed" and same-tree verified_closed must NOT count as verified closure.
    state = applyReviewRound(state, {
      round_number: 2,
      head_sha: H1,
      tree_sha: T1,
      findings: [
        { root_cause_id: "rc_persistent", path: "src/a.ts", line: 10, severity: "high", action: "fixed" },
        { root_cause_id: "rc_flaky_fix", path: "src/b.ts", line: 20, severity: "high", status: "verified_closed" },
      ],
    });
    expect(summarizeDefectTracking(state).never_resolved_ids).toEqual(["rc_flaky_fix", "rc_persistent"]);
    expect(summarizeDefectTracking(state).reopened_ids).toEqual([]);

    // Round 3 on new tree T2: rc_flaky_fix achieves verified closure; rc_persistent remains open.
    state = applyReviewRound(state, {
      round_number: 3,
      head_sha: H2,
      tree_sha: T2,
      findings: [
        { root_cause_id: "rc_persistent", path: "src/a.ts", line: 15, severity: "high", status: "open" },
        { root_cause_id: "rc_flaky_fix", path: "src/b.ts", line: 20, severity: "high", status: "verified_closed" },
      ],
    });
    expect(summarizeDefectTracking(state).verified_closed_ids).toEqual(["rc_flaky_fix"]);
    expect(summarizeDefectTracking(state).never_resolved_ids).toEqual(["rc_persistent"]);

    // Round 4 on new tree T3: rc_flaky_fix reappears with plain status="open" -> transitions to reopened.
    state = applyReviewRound(state, {
      round_number: 4,
      head_sha: H3,
      tree_sha: T3,
      findings: [
        { root_cause_id: "rc_persistent", path: "src/a.ts", line: 25, severity: "high", status: "open" },
        { root_cause_id: "rc_flaky_fix", path: "src/b.ts", line: 30, severity: "high", status: "open" },
      ],
    });
    const s4 = summarizeDefectTracking(state);
    expect(s4.never_resolved_ids).toEqual(["rc_persistent"]);
    expect(s4.reopened_ids).toEqual(["rc_flaky_fix"]);
    expect(state.defects["rc_persistent"]!.ever_closed).toBe(false);
    expect(state.defects["rc_persistent"]!.reopen_count).toBe(0);
    expect(state.defects["rc_flaky_fix"]!.ever_closed).toBe(true);
    expect(state.defects["rc_flaky_fix"]!.reopen_count).toBe(1);

    // Staying open in Round 5 does not double-count reopen_count.
    state = applyReviewRound(state, {
      round_number: 5,
      head_sha: H4,
      tree_sha: T4,
      findings: [
        { root_cause_id: "rc_persistent", path: "src/a.ts", line: 25, severity: "high", status: "open" },
        { root_cause_id: "rc_flaky_fix", path: "src/b.ts", line: 30, severity: "high", status: "open" },
      ],
    });
    expect(state.defects["rc_flaky_fix"]!.reopen_count).toBe(1);
    expect(state.defects["rc_flaky_fix"]!.lifecycle).toBe("reopened");

    // Same-round conflicting verified_closed + open keeps defect never_resolved with 0 closures.
    const conflictRound = applyReviewRound(createDefectTrackingState(), {
      round_number: 1,
      head_sha: H1,
      tree_sha: T1,
      findings: [
        { root_cause_id: "rc_conflict", path: "src/c.ts", line: 5, severity: "high", status: "verified_closed" },
        { root_cause_id: "rc_conflict", path: "src/c.ts", line: 5, severity: "high", status: "open" },
      ],
    });
    expect(conflictRound.defects["rc_conflict"]!.lifecycle).toBe("never_resolved");
    expect(conflictRound.defects["rc_conflict"]!.ever_closed).toBe(false);
    expect(conflictRound.progress.verified_closures).toBe(0);
  });

  test("property 5: unresolved critical defects survive progress reset and identity state stays separate from counters", () => {
    let state = createDefectTrackingState();
    state = applyReviewRound(state, {
      round_number: 1,
      branch: "feat/old",
      head_sha: H1,
      tree_sha: T1,
      findings: [
        { root_cause_id: "rc_crit_auth", path: "src/auth.ts", line: 12, severity: "critical", status: "open" },
        { root_cause_id: "rc_med_log", path: "src/log.ts", line: 8, severity: "medium", status: "open" },
      ],
    });
    state = applyReviewRound(state, {
      round_number: 2,
      branch: "feat/old",
      head_sha: H2,
      tree_sha: T2,
      findings: [
        { root_cause_id: "rc_crit_auth", path: "src/auth.ts", line: 12, severity: "critical", status: "open" },
        { root_cause_id: "rc_med_log", path: "src/log.ts", line: 8, severity: "medium", status: "verified_closed" },
      ],
    });
    expect(state.progress.rounds_observed).toBe(2);
    expect(state.progress.verified_closures).toBe(1);

    const beforeSnapshot = JSON.stringify(state);
    const reset = resetDefectProgress(state, { resetAtUtc: EXACT_NOW_ISO, pruneClosed: true });
    // Pure function: input state untouched.
    expect(JSON.stringify(state)).toBe(beforeSnapshot);
    // Progress counters reset independently while defect identity preserves unresolved critical.
    expect(reset.progress).toEqual({
      rounds_observed: 0,
      total_findings_seen: 0,
      verified_closures: 0,
      new_defects: 0,
      reset_count: 1,
      last_reset_at_utc: EXACT_NOW_ISO,
    });
    expect(summarizeDefectTracking(reset).unresolved_critical_ids).toEqual(["rc_crit_auth"]);
    expect(summarizeDefectTracking(reset).preserved_across_reset_ids).toEqual(["rc_crit_auth"]);
    expect(summarizeDefectTracking(reset).verified_closed_ids).toEqual([]);

    // Post-reset round omitting the critical cannot make it disappear.
    const afterOmit = applyReviewRound(reset, {
      round_number: 1,
      branch: "feat/new",
      head_sha: H3,
      tree_sha: T3,
      findings: [],
    });
    const omitSummary = summarizeDefectTracking(afterOmit);
    expect(omitSummary.unresolved_critical_ids).toEqual(["rc_crit_auth"]);
    expect(omitSummary.omitted_unresolved_critical_ids).toEqual(["rc_crit_auth"]);
    expect(afterOmit.progress.rounds_observed).toBe(1);

    // Same-tree closure attempt after reset (reusing T2 where critical was last open) is rejected.
    const sameTreeAttempt = applyReviewRound(reset, {
      round_number: 1,
      branch: "feat/new",
      head_sha: H2,
      tree_sha: T2,
      findings: [{ root_cause_id: "rc_crit_auth", path: "src/auth.ts", line: 12, severity: "critical", status: "verified_closed" }],
    });
    expect(summarizeDefectTracking(sameTreeAttempt).unresolved_critical_ids).toEqual(["rc_crit_auth"]);

    // Genuine verified closure on changed tree T3 closes cleanly and clears omitted criticals.
    const resolved = applyReviewRound(afterOmit, {
      round_number: 2,
      branch: "feat/new",
      head_sha: H3,
      tree_sha: T3,
      findings: [{ root_cause_id: "rc_crit_auth", path: "src/auth.ts", line: 12, severity: "critical", status: "verified_closed" }],
    });
    expect(summarizeDefectTracking(resolved).unresolved_critical_ids).toEqual([]);
    expect(summarizeDefectTracking(resolved).omitted_unresolved_critical_ids).toEqual([]);
  });
});

describe("review-defect-identity: default-OFF policy, TTL expiry, and approvals glue", () => {
  test("live gating is strictly default-OFF and fails off on missing, malformed, or expired TTL", () => {
    expect(resolveDefectIdentityGatePolicy({}, NOW_MS)).toEqual({
      mode: "shadow",
      liveGating: false,
      shadowEmission: true,
      source: "default_off",
      expiresAtUtc: null,
    });
    expect(isDefectIdentityGateEnabled({}, NOW_MS)).toBe(false);

    // Trial flag without TTL or with malformed/expired/exact-boundary TTL fails OFF.
    expect(resolveDefectIdentityGatePolicy({ [SPEED_TRIAL_ENV]: "1" }, NOW_MS).source).toBe("ttl_invalid");
    expect(isDefectIdentityGateEnabled({ [SPEED_TRIAL_ENV]: "1" }, NOW_MS)).toBe(false);
    expect(resolveDefectIdentityGatePolicy({ [SPEED_TRIAL_ENV]: "1", [SPEED_TRIAL_EXPIRES_ENV]: "2026-12-20" }, NOW_MS).source).toBe("ttl_invalid");
    expect(resolveDefectIdentityGatePolicy({ [SPEED_TRIAL_ENV]: "1", [SPEED_TRIAL_EXPIRES_ENV]: PAST_ISO }, NOW_MS).source).toBe("ttl_expired");
    expect(resolveDefectIdentityGatePolicy({ [SPEED_TRIAL_ENV]: "1", [SPEED_TRIAL_EXPIRES_ENV]: EXACT_NOW_ISO }, NOW_MS).source).toBe("ttl_expired");
    expect(isDefectIdentityGateEnabled({ [SPEED_TRIAL_ENV]: "1", [SPEED_TRIAL_EXPIRES_ENV]: PAST_ISO }, NOW_MS)).toBe(false);

    // Trial flag with valid unexpired TTL enables live gating.
    expect(resolveDefectIdentityGatePolicy({ [SPEED_TRIAL_ENV]: "1", [SPEED_TRIAL_EXPIRES_ENV]: FUTURE_ISO }, NOW_MS)).toEqual({
      mode: "live_gate",
      liveGating: true,
      shadowEmission: true,
      source: "speed_trial",
      expiresAtUtc: FUTURE_ISO,
    });

    // Explicit gate flag enables live gating, honors optional TTL, and explicit "0" overrides trial flag.
    expect(resolveDefectIdentityGatePolicy({ [DEFECT_IDENTITY_GATE_ENV]: "1" }, NOW_MS).liveGating).toBe(true);
    expect(resolveDefectIdentityGatePolicy({ [DEFECT_IDENTITY_GATE_ENV]: "1", [DEFECT_IDENTITY_GATE_EXPIRES_ENV]: PAST_ISO }, NOW_MS).liveGating).toBe(false);
    expect(resolveDefectIdentityGatePolicy({ [DEFECT_IDENTITY_GATE_ENV]: "1", [DEFECT_IDENTITY_GATE_EXPIRES_ENV]: FUTURE_ISO }, NOW_MS).liveGating).toBe(true);
    expect(resolveDefectIdentityGatePolicy({ [DEFECT_IDENTITY_GATE_ENV]: "0", [SPEED_TRIAL_ENV]: "1", [SPEED_TRIAL_EXPIRES_ENV]: FUTURE_ISO }, NOW_MS)).toEqual({
      mode: "shadow",
      liveGating: false,
      shadowEmission: true,
      source: "explicit_off",
      expiresAtUtc: null,
    });
  });

  test("reconcileScannedVoiceRows emits read-only shadow by default and blocks dropped criticals only when explicitly opted in", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-defect-id-"));
    const shadowLogPath = path.join(tmpDir, "shadow.jsonl");
    try {
      const roundsDroppingCriticalOnReset: ReconcileRoundLike[] = [
        {
          pass: 1,
          head: H1,
          tree: T1,
          bindingState: "verified",
          startWtree: T1,
          endWtree: T1,
          findings: [{ root_cause_id: "rc_dropped_crit", path: "src/pay.ts", line: 40, severity: "critical", status: "open" }],
        },
        {
          pass: 1,
          head: H2,
          tree: T2,
          bindingState: "verified",
          startWtree: T2,
          endWtree: T2,
          findings: [],
        },
      ];

      // 1. Default-OFF: read-only shadow emitted, return value remains strictly { ok: true }.
      const shadows: DefectIdentityEvaluation[] = [];
      const defaultRes = reconcileScannedVoiceRows(roundsDroppingCriticalOnReset, [], [], {
        env: {},
        nowMs: NOW_MS,
        shadowLogPath,
        onShadow: (ev) => shadows.push(ev),
      });
      expect(defaultRes).toEqual({ ok: true });
      expect(shadows).toHaveLength(1);
      expect(shadows[0]!.policy.mode).toBe("shadow");
      expect(shadows[0]!.blocked).toBe(false);
      expect(shadows[0]!.summary.omitted_unresolved_critical_ids).toEqual(["rc_dropped_crit"]);
      const shadowLines = fs.readFileSync(shadowLogPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(shadowLines).toHaveLength(1);
      expect(shadowLines[0].mode).toBe("shadow");
      expect(shadowLines[0].blocked).toBe(false);

      // 2. Expired TTL trial flag: fails OFF, remains { ok: true }.
      expect(reconcileScannedVoiceRows(roundsDroppingCriticalOnReset, [], [], {
        env: { [SPEED_TRIAL_ENV]: "1", [SPEED_TRIAL_EXPIRES_ENV]: PAST_ISO },
        nowMs: NOW_MS,
      })).toEqual({ ok: true });

      // 3. Opt-in explicit gate flag: live gate blocks dropped critical.
      expect(reconcileScannedVoiceRows(roundsDroppingCriticalOnReset, [], [], {
        env: { [DEFECT_IDENTITY_GATE_ENV]: "1" },
        nowMs: NOW_MS,
      })).toEqual({ ok: false, reason: "defect_identity_unresolved_critical_dropped" });

      // 4. Opt-in unexpired trial flag: live gate blocks dropped critical.
      expect(reconcileScannedVoiceRows(roundsDroppingCriticalOnReset, [], [], {
        env: { [SPEED_TRIAL_ENV]: "1", [SPEED_TRIAL_EXPIRES_ENV]: FUTURE_ISO },
        nowMs: NOW_MS,
      })).toEqual({ ok: false, reason: "defect_identity_unresolved_critical_dropped" });

      // 5. Opt-in live gate passes cleanly when critical is legitimately verified_closed on changed tree.
      const cleanResolution: ReconcileRoundLike[] = [
        roundsDroppingCriticalOnReset[0]!,
        {
          pass: 2,
          head: H2,
          tree: T2,
          bindingState: "verified",
          startWtree: T2,
          endWtree: T2,
          findings: [{ root_cause_id: "rc_dropped_crit", path: "src/pay.ts", line: 40, severity: "critical", status: "verified_closed" }],
        },
      ];
      expect(reconcileScannedVoiceRows(cleanResolution, [], [], {
        env: { [DEFECT_IDENTITY_GATE_ENV]: "1" },
        nowMs: NOW_MS,
      })).toEqual({ ok: true });

      // 6. Shadow callback, unwritable path, and symlinked shadowLogPath fail open without throwing or following symlinks.
      const evalFailOpen = evaluateDefectIdentityGate(roundsDroppingCriticalOnReset, {
        env: {},
        nowMs: NOW_MS,
        shadowLogPath: path.join(tmpDir, "missing-dir", "shadow.jsonl"),
        onShadow: () => { throw new Error("shadow listener error"); },
      });
      expect(evalFailOpen.blocked).toBe(false);

      const symlinkTarget = path.join(tmpDir, "target.jsonl");
      const symlinkPath = path.join(tmpDir, "shadow-link.jsonl");
      fs.writeFileSync(symlinkTarget, "untouched\n", "utf8");
      fs.symlinkSync(symlinkTarget, symlinkPath);
      const evalSymlink = evaluateDefectIdentityGate(roundsDroppingCriticalOnReset, {
        env: {},
        nowMs: NOW_MS,
        shadowLogPath: symlinkPath,
      });
      expect(evalSymlink.blocked).toBe(false);
      expect(fs.readFileSync(symlinkTarget, "utf8")).toBe("untouched\n");

      // 7. Env-configured shadow log emits read-only shadow even through 3-arg production reconciliation calls.
      const envShadowPath = path.join(tmpDir, "env-shadow.jsonl");
      const prevEnvVal = process.env[DEFECT_IDENTITY_SHADOW_LOG_ENV];
      process.env[DEFECT_IDENTITY_SHADOW_LOG_ENV] = envShadowPath;
      try {
        expect(reconcileScannedVoiceRows(roundsDroppingCriticalOnReset, [], [])).toEqual({ ok: true });
      } finally {
        if (prevEnvVal === undefined) delete process.env[DEFECT_IDENTITY_SHADOW_LOG_ENV];
        else process.env[DEFECT_IDENTITY_SHADOW_LOG_ENV] = prevEnvVal;
      }
      const envShadowLines = fs.readFileSync(envShadowPath, "utf8").trim().split("\n");
      expect(envShadowLines).toHaveLength(1);
      expect(JSON.parse(envShadowLines[0]!)).toMatchObject({ mode: "shadow", blocked: false });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("review-defect-identity: review hardening regressions", () => {
  test("prototype-property defect IDs, aliases, paths, and severities never pollute Object.prototype or throw", () => {
    const protoRounds: ReconcileRoundLike[] = [
      {
        pass: 1,
        head: H1,
        tree: T1,
        bindingState: "verified",
        startWtree: T1,
        endWtree: T1,
        findings: [
          { root_cause_id: "__proto__", path: "src/a.ts", line: 42, severity: "critical", status: "open" },
          { root_cause_id: "constructor", path: "src/b.ts", line: 10, severity: "toString", status: "open" },
          { root_cause_id: "toString", path: "valueOf", line: 7, severity: "high", status: "open" },
          { root_cause_id: "hasOwnProperty", path: "src/d.ts", line: 3, severity: "critical", status: "open", caused_by_defect_id: "__proto__" },
        ],
      },
      {
        pass: 2,
        head: H2,
        tree: T2,
        bindingState: "verified",
        startWtree: T2,
        endWtree: T2,
        findings: [
          { root_cause_id: "__proto__", path: "src/a.ts", line: 42, severity: "critical", status: "verified_closed" },
          { root_cause_id: "constructor", path: "src/b.ts", line: 12, severity: "high", status: "open" },
        ],
      },
    ];

    // Default-OFF reconciliation must succeed cleanly without throwing or polluting Object.prototype.
    expect(reconcileScannedVoiceRows(protoRounds, [], [], { env: {}, nowMs: NOW_MS })).toEqual({ ok: true });
    expect(Object.hasOwn(Object.prototype, "current_path")).toBe(false);
    expect(Object.hasOwn(Object.prototype, "current_line")).toBe(false);
    expect(Object.hasOwn(Object.prototype, "last_open_tree_sha")).toBe(false);

    let state = createDefectTrackingState();
    state = applyReviewRound(state, {
      round_number: 1,
      head_sha: H1,
      tree_sha: T1,
      file_renames: { constructor: "src/renamed.ts" },
      findings: protoRounds[0]!.findings,
    });
    state = applyReviewRound(state, {
      round_number: 2,
      head_sha: H2,
      tree_sha: T2,
      findings: protoRounds[1]!.findings,
    });
    const reset = resetDefectProgress(state, { pruneClosed: true });
    const summary = summarizeDefectTracking(reset);
    expect(summary.verified_closed_ids).toEqual(["__proto__"]); // pinned by open child hasOwnProperty
    expect(summary.open_ids).toEqual(["constructor", "hasOwnProperty", "toString"]);
    expect(summary.unresolved_critical_ids).toEqual(["hasOwnProperty"]);
    expect(Object.hasOwn(Object.prototype, "current_path")).toBe(false);
  });

  test("distinct fingerprints or ledger_ids with identical prose and location never collapse into one defect", () => {
    let state = createDefectTrackingState();
    state = applyReviewRound(state, {
      round_number: 1,
      head_sha: H1,
      tree_sha: T1,
      findings: [
        { fingerprint: "fp-charge-a", path: "src/pay.ts", line: 42, category: "correctness", symbol: "charge", summary: "Double charge on retry", severity: "critical", status: "open" },
        { fingerprint: "fp-charge-b", path: "src/pay.ts", line: 42, category: "correctness", symbol: "charge", summary: "Double charge on retry", severity: "critical", status: "open" },
        { ledger_id: "L-101", path: "src/pay.ts", line: 42, category: "correctness", symbol: "charge", summary: "Double charge on retry", severity: "critical", status: "open" },
      ],
    });
    expect(summarizeDefectTracking(state).unresolved_critical_ids).toEqual(["L-101", "fp-charge-a", "fp-charge-b"]);

    // Closing only fp-charge-a on a changed tree leaves fp-charge-b and L-101 unresolved.
    state = applyReviewRound(state, {
      round_number: 2,
      head_sha: H2,
      tree_sha: T2,
      findings: [
        { fingerprint: "fp-charge-a", path: "src/pay.ts", line: 42, category: "correctness", symbol: "charge", summary: "Double charge on retry", severity: "critical", status: "verified_closed" },
      ],
    });
    const reset = resetDefectProgress(state);
    const afterOmission = applyReviewRound(reset, {
      round_number: 1,
      head_sha: H3,
      tree_sha: T3,
      findings: [],
    });
    expect(summarizeDefectTracking(afterOmission).omitted_unresolved_critical_ids).toEqual(["L-101", "fp-charge-b"]);
  });

  test("regressions retaining causal metadata close cleanly on a changed tree while preserving cascade lineage", () => {
    let state = createDefectTrackingState();
    state = applyReviewRound(state, {
      round_number: 1,
      head_sha: H1,
      tree_sha: T1,
      findings: [{ root_cause_id: "rc_orig", path: "src/auth.ts", line: 10, severity: "critical", status: "open" }],
    });
    state = applyReviewRound(state, {
      round_number: 2,
      head_sha: H2,
      tree_sha: T2,
      findings: [
        { root_cause_id: "rc_orig", path: "src/auth.ts", line: 10, severity: "critical", status: "verified_closed" },
        { root_cause_id: "rc_reg", caused_by_defect_id: "rc_orig", path: "src/auth.ts", line: 22, severity: "critical", status: "open" },
      ],
    });
    // Same-tree closure attempt stays open.
    state = applyReviewRound(state, {
      round_number: 3,
      head_sha: H2,
      tree_sha: T2,
      findings: [
        { root_cause_id: "rc_reg", caused_by_defect_id: "rc_orig", is_regression: true, path: "src/auth.ts", line: 22, severity: "critical", status: "verified_closed" },
      ],
    });
    expect(summarizeDefectTracking(state).unresolved_critical_ids).toEqual(["rc_reg"]);

    // Changed-tree verified_closed retaining caused_by_defect_id and is_regression closes cleanly.
    state = applyReviewRound(state, {
      round_number: 4,
      head_sha: H3,
      tree_sha: T3,
      findings: [
        { root_cause_id: "rc_reg", caused_by_defect_id: "rc_orig", is_regression: true, path: "src/auth.ts", line: 22, severity: "critical", status: "verified_closed" },
      ],
    });
    const closedSummary = summarizeDefectTracking(state);
    expect(closedSummary.unresolved_critical_ids).toEqual([]);
    expect(closedSummary.open_regression_ids).toEqual([]);
    expect(closedSummary.verified_closed_ids).toEqual(["rc_orig", "rc_reg"]);
    expect(closedSummary.regression_cascades).toEqual([
      { root_defect_id: "rc_orig", chain_ids: ["rc_orig", "rc_reg"], open_ids: [], depth: 1 },
    ]);

    // Subsequent reset omitting closed regression does not trigger a false live-gate block.
    const postReset = applyReviewRound(resetDefectProgress(state), {
      round_number: 1,
      head_sha: H4,
      tree_sha: T4,
      findings: [],
    });
    expect(summarizeDefectTracking(postReset).omitted_unresolved_critical_ids).toEqual([]);
  });

  test("same-round verified_closed + open conflict on an already-reopened defect preserves reopened lifecycle", () => {
    let state = createDefectTrackingState();
    state = applyReviewRound(state, {
      round_number: 1,
      head_sha: H1,
      tree_sha: T1,
      findings: [{ root_cause_id: "rc_reopen_conflict", path: "src/a.ts", line: 10, severity: "high", status: "open" }],
    });
    state = applyReviewRound(state, {
      round_number: 2,
      head_sha: H2,
      tree_sha: T2,
      findings: [{ root_cause_id: "rc_reopen_conflict", path: "src/a.ts", line: 10, severity: "high", status: "verified_closed" }],
    });
    state = applyReviewRound(state, {
      round_number: 3,
      head_sha: H3,
      tree_sha: T3,
      findings: [{ root_cause_id: "rc_reopen_conflict", path: "src/a.ts", line: 10, severity: "high", status: "open" }],
    });
    expect(state.defects.rc_reopen_conflict).toMatchObject({ lifecycle: "reopened", ever_closed: true, reopen_count: 1 });

    // Multi-voice round 4 emits both verified_closed and open on the already-reopened defect.
    state = applyReviewRound(state, {
      round_number: 4,
      head_sha: H4,
      tree_sha: T4,
      findings: [
        { root_cause_id: "rc_reopen_conflict", path: "src/a.ts", line: 10, severity: "high", status: "verified_closed" },
        { root_cause_id: "rc_reopen_conflict", path: "src/a.ts", line: 10, severity: "high", status: "open" },
      ],
    });
    expect(state.defects.rc_reopen_conflict).toMatchObject({ lifecycle: "reopened", ever_closed: true, reopen_count: 1 });
    expect(state.progress.verified_closures).toBe(1);
    expect(summarizeDefectTracking(state).reopened_ids).toEqual(["rc_reopen_conflict"]);
    expect(summarizeDefectTracking(state).never_resolved_ids).toEqual([]);
  });
});
