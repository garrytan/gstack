import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { appendRows, buildRow, locate } from "../lib/approval-record";
import {
  branchRoundsPath,
  evaluateDispatchGate,
  readBranchRoundLedger,
  readBranchRoundSummary,
  reconcileExternalPrHistoryFromBody,
  recordBranchStop,
  recordDispatchedRound,
  recordExternalPrHistory,
  type BranchRoundLedger,
} from "../lib/branch-review-rounds";
import {
  buildPilotPolicyConfig,
  CONVERGENCE_ROLLBACK_ENV,
  CONVERGENCE_TOGGLE_ENV,
  type DecisionPointInput,
  type Finding,
  type RoundSnapshot,
} from "../lib/review-convergence";
import {
  bindLiveDecisionInput,
  convergenceStatePath,
  evaluateBranchConvergencePilot,
  hasPriorLockedStop,
  isStructurallyValidInput,
} from "../lib/review-convergence-pilot";
import {
  convergenceShadowPath,
  parseReviewLogMeta,
  readPriorShadowSummary,
  recordShadowConvergenceTelemetry,
  type ShadowConvergenceTelemetry,
} from "../lib/review-convergence-shadow";
import { spawnSync } from "../lib/spawn-sync";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const REVIEW_PLAN_BIN = path.join(REPO_ROOT, "bin", "gstack-review-plan");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on temp dirs.
    }
  }
});

function git(cwd: string, args: string[], env: Record<string, string | undefined> = process.env): string {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 15_000,
    env: {
      ...env,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${r.status}): ${r.stderr ?? ""}`);
  }
  return (r.stdout ?? "").trim();
}

function makeFixtureRepo(branchName = "feat/pilot-test"): {
  repoDir: string;
  stateRoot: string;
  env: Record<string, string | undefined>;
  head: string;
  tree: string;
  branch: string;
  slug: string;
} {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-conv-pilot-"));
  tempDirs.push(baseDir);
  const repoDir = path.join(baseDir, "repo");
  const stateRoot = path.join(baseDir, "state");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });

  git(repoDir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# demo\n");
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "initial commit"]);

  git(repoDir, ["checkout", "-b", branchName]);
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 2;\nexport function add(a: number, b: number) { return a + b; }\n");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "feature commit"]);

  const head = git(repoDir, ["rev-parse", "HEAD"]).toLowerCase();
  const tree = git(repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();
  const slug = "demo-repo";
  const env: Record<string, string | undefined> = {
    ...process.env,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_PROJECT_SLUG: slug,
    [CONVERGENCE_TOGGLE_ENV]: undefined,
    [CONVERGENCE_ROLLBACK_ENV]: undefined,
    GSTACK_OBJECTIVE_COST_USD: undefined,
    GSTACK_OBJECTIVE_LIST_COST_USD: undefined,
    GSTACK_OBJECTIVE_CHARGED_COST_USD: undefined,
    GSTACK_THREAD_ID: undefined,
    GSTACK_MULTI_PR_SHARED_THREAD: undefined,
  };
  return { repoDir, stateRoot, env, head, tree, branch: branchName, slug };
}

function mkFinding(
  id: string,
  rc: string,
  severity: Finding["severity"],
  status: Finding["status"],
  sha: string,
): Finding {
  return {
    finding_id: id,
    root_cause_id: rc,
    classification: "substantive_blocker",
    severity,
    status,
    is_regression: false,
    evidence: {
      revision_sha: sha,
      reproducer_type: "failing_regression_test",
      reproducer_ref: `test/${rc}.test.ts::${id}`,
      verification_receipt: `verified:${status}@${sha.slice(0, 8)}`,
    },
  };
}

function writeLedgerRounds(
  repoDir: string,
  env: Record<string, string | undefined>,
  branch: string,
  slug: string,
  rounds: BranchRoundLedger["rounds"],
  stops: BranchRoundLedger["stops"] = [],
): void {
  const loc = branchRoundsPath(repoDir, env, branch);
  fs.mkdirSync(path.dirname(loc.file), { recursive: true });
  const ledger: BranchRoundLedger = {
    v: 1,
    branch,
    slug,
    updated_at: new Date().toISOString(),
    rounds,
    stops,
  };
  fs.writeFileSync(loc.file, JSON.stringify(ledger, null, 2));
}

function mkConvergingInput(
  head: string,
  tree: string,
  roundsCount: 2 | 3 | 4 = 2,
  overrides: Partial<DecisionPointInput> = {},
): DecisionPointInput {
  const nowIso = new Date().toISOString();
  const r1Iso = new Date(Date.now() - 120_000).toISOString();
  const r2Iso = new Date(Date.now() - 60_000).toISOString();
  const r3Iso = new Date(Date.now() - 30_000).toISOString();
  const r4Iso = new Date(Date.now() - 10_000).toISOString();
  const h1 = "1111111111111111111111111111111111111111";

  const rounds: RoundSnapshot[] = [
    {
      round_number: 1,
      pr_ref: "demo/repo#42",
      evaluated_head_sha: h1,
      evaluated_tree_sha: null,
      evaluated_at_utc: r1Iso,
      scope_drift_detected: false,
      round_review_cost_usd: 5,
      round_implementation_cost_usd: 8,
      findings: [
        mkFinding("f1_1", "rc_01", "high", "open", h1),
        mkFinding("f1_2", "rc_02", "high", "open", h1),
        mkFinding("f1_3", "rc_03", "medium", "open", h1),
        mkFinding("f1_4", "rc_04", "medium", "open", h1),
      ],
    },
    {
      round_number: 2,
      pr_ref: "demo/repo#42",
      evaluated_head_sha: head,
      evaluated_tree_sha: tree,
      evaluated_at_utc: r2Iso,
      scope_drift_detected: false,
      round_review_cost_usd: 4,
      round_implementation_cost_usd: 6,
      findings: [
        mkFinding("f2_c1", "rc_01", "high", "verified_closed", head),
        mkFinding("f2_c2", "rc_02", "high", "verified_closed", head),
        mkFinding("f2_o3", "rc_03", "medium", "open", head),
        mkFinding("f2_o4", "rc_04", "medium", "open", head),
      ],
    },
  ];
  if (roundsCount >= 3) {
    rounds.push({
      round_number: 3,
      pr_ref: "demo/repo#42",
      evaluated_head_sha: head,
      evaluated_tree_sha: tree,
      evaluated_at_utc: r3Iso,
      scope_drift_detected: false,
      round_review_cost_usd: 3,
      round_implementation_cost_usd: 4,
      findings: [
        mkFinding("f3_c3", "rc_03", "medium", "verified_closed", head),
        mkFinding("f3_o4", "rc_04", "low", "open", head),
      ],
    });
  }
  if (roundsCount >= 4) {
    rounds.push({
      round_number: 4,
      pr_ref: "demo/repo#42",
      evaluated_head_sha: head,
      evaluated_tree_sha: tree,
      evaluated_at_utc: r4Iso,
      scope_drift_detected: false,
      round_review_cost_usd: 2,
      round_implementation_cost_usd: 3,
      findings: [mkFinding("f4_o4", "rc_04", "low", "open", head)],
    });
  }

  return {
    schema_version: "1.0.0",
    decision_timestamp_utc: nowIso,
    current_head_sha: head,
    current_tree_sha: tree,
    lineage: {
      objective_id: "OBJ-DEMO-42",
      owner_captain: "maintainer-alpha",
      objective_started_at_utc: new Date(Date.now() - 3_600_000).toISOString(),
      current_pr_ref: "demo/repo#42",
      current_pr_elapsed_wall_seconds: 1800,
      current_pr_review_cost_usd: 9,
      current_pr_implementation_cost_usd: 14,
      predecessor_attempts: [],
      supersedes_ref: null,
      material_redesign_declared: false,
      inherited_reproducers: [],
      prior_r171_stop_locked: false,
      prior_stopped_attempt_exists: false,
    },
    rounds,
    captain_authorization:
      roundsCount >= 3
        ? {
            captain_id: "maintainer-alpha",
            authorized_for_round: 4,
            rationale: "Single residual low blocker converging cleanly after verified closures.",
            authorized_at_utc: r3Iso,
            within_existing_authority: true,
            target_head_sha: head,
          }
        : null,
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

function writeConvergenceState(env: Record<string, string | undefined>, slug: string, branch: string, state: unknown): string {
  const file = convergenceStatePath(env, slug, branch);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
  return file;
}

function readShadowEntries(env: Record<string, string | undefined>, slug: string, branch: string): ShadowConvergenceTelemetry[] {
  const file = convergenceShadowPath(env, slug, branch);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ShadowConvergenceTelemetry);
}

function makeTwoCompletedRounds(head: string, tree: string, fixedClocks = false): BranchRoundLedger["rounds"] {
  const now = Date.now();
  const t1Start = fixedClocks ? "2026-12-10T10:00:00.000Z" : new Date(now - 40 * 60_000).toISOString();
  const t1End = fixedClocks ? "2026-12-10T10:05:00.000Z" : new Date(now - 35 * 60_000).toISOString();
  const t2Start = fixedClocks ? "2026-12-10T13:05:00.000Z" : new Date(now - 10 * 60_000).toISOString();
  const t2End = fixedClocks ? "2026-12-10T13:11:00.000Z" : new Date(now - 4 * 60_000).toISOString();
  return [
    {
      id: "r1",
      round_kind: "full",
      source: "dispatch",
      head: "1111111111111111111111111111111111111111",
      tree: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      started_at: t1Start,
      completed_at: t1End,
      status: "issues_found",
      blocking_open: ["app.ts:1:bug", "app.ts:2:bug", "app.ts:3:bug", "app.ts:4:bug"],
      evidence_paths: [],
    },
    {
      id: "r2",
      round_kind: "full",
      source: "dispatch",
      head,
      tree,
      started_at: t2Start,
      completed_at: t2End,
      status: "issues_found",
      blocking_open: ["app.ts:3:bug", "app.ts:4:bug"],
      evidence_paths: [],
    },
  ];
}

describe("review-convergence-pilot: default-OFF equivalence & no self-exemption", () => {
  test("Default-OFF equivalence: unset, '0', and 'true' keep standing 2-round cap identical even with converging state on disk", () => {
    const fx = makeFixtureRepo();
    writeLedgerRounds(fx.repoDir, fx.env, fx.branch, fx.slug, makeTwoCompletedRounds(fx.head, fx.tree));
    // Even if state file on disk claims pilot_enabled: true, live env strictly governs.
    writeConvergenceState(fx.env, fx.slug, fx.branch, mkConvergingInput(fx.head, fx.tree, 2));

    for (const toggle of [undefined, "0", "true", "yes", " 1 "]) {
      const env = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: toggle };
      const gate = evaluateDispatchGate(fx.repoDir, env, {
        kind: "plan",
        nextStep: "stop",
        pass: 2,
        last: "full",
        blockingOpen: true,
        base: "main",
      });
      expect(gate).not.toBeNull();
      expect(gate!.allowed).toBe(false);
      expect(gate!.mode).toBe("blocked");
      expect(gate!.convergence).toBeUndefined();
      expect(gate!.lines.some((l) => l.includes("CONVERGENCE_PILOT"))).toBe(false);
      expect(gate!.lines[0]).toContain("PR_ROUND_CAP:");
    }

    // Shadow telemetry was recorded unconditionally without altering any decision.
    const shadows = readShadowEntries(fx.env, fx.slug, fx.branch);
    expect(shadows.length).toBe(5);
    for (const s of shadows) {
      expect(s.pilot_enabled).toBe(false);
      expect(s.shadow_only).toBe(true);
      expect(s.non_mutating).toBe(true);
      expect(s.standing_allowed).toBe(false);
      expect(s.standing_mode).toBe("blocked");
      expect(s.shadow_evaluation.evaluated).toBe(true);
      expect(s.shadow_evaluation.would_decision).toBe("allow_autonomous_r3");
    }
  });

  test("No self-exemption: prior stopped branches (ledger.stops, stop receipt body, explicit lock, or new commit on stopped branch) NEVER unlock R3/R4", () => {
    const fx = makeFixtureRepo("feat/prior-stopped");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" };

    // Case A: existing cap-stop entry in ledger.stops
    writeLedgerRounds(
      fx.repoDir,
      envOn,
      fx.branch,
      fx.slug,
      makeTwoCompletedRounds(fx.head, fx.tree),
      [
        {
          at: "2026-12-10T13:12:00.000Z",
          run: "ship-prior",
          head: fx.head,
          tree: fx.tree,
          rounds: 2,
          cap: 2,
          reason: "PR_ROUND_CAP",
          unresolved_blockers: ["app.ts:3:bug"],
          evidence_paths: [],
          source: "stop",
        },
      ],
    );
    writeConvergenceState(envOn, fx.slug, fx.branch, mkConvergingInput(fx.head, fx.tree, 2));

    const gateStopped = evaluateDispatchGate(fx.repoDir, envOn, {
      kind: "plan",
      nextStep: "stop",
      pass: 2,
      last: "full",
      blockingOpen: true,
      base: "main",
    });
    expect(gateStopped!.allowed).toBe(false);
    expect(gateStopped!.mode).toBe("blocked");
    expect(gateStopped!.lines.some((l) => l.includes("prior_r171_stop_locked"))).toBe(true);

    // Case B: adding a new commit on top of the previously stopped branch STILL cannot self-exempt
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 3;\n");
    git(fx.repoDir, ["add", "app.ts"]);
    git(fx.repoDir, ["commit", "-m", "post-stop attempt"]);
    const newHead = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const newTree = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();
    writeConvergenceState(envOn, fx.slug, fx.branch, mkConvergingInput(newHead, newTree, 2));

    const gateAfterCommit = evaluateDispatchGate(fx.repoDir, envOn, {
      kind: "plan",
      nextStep: "stop",
      pass: 2,
      last: "full",
      blockingOpen: true,
      base: "main",
    });
    expect(gateAfterCommit!.allowed).toBe(false);
    expect(gateAfterCommit!.lines.some((l) => l.includes("prior_r171_stop_locked"))).toBe(true);

    // Case C: PR body carrying mark:"stop" receipt run locks branch even with empty local stops
    const fxBody = makeFixtureRepo("feat/pr-body-stop");
    const envBodyOn = { ...fxBody.env, [CONVERGENCE_TOGGLE_ENV]: "1" };
    writeLedgerRounds(fxBody.repoDir, envBodyOn, fxBody.branch, fxBody.slug, makeTwoCompletedRounds(fxBody.head, fxBody.tree), []);
    writeConvergenceState(envBodyOn, fxBody.slug, fxBody.branch, mkConvergingInput(fxBody.head, fxBody.tree, 2));
    const stoppedBody = [
      "Summary.",
      "```gstack-receipt-runs",
      JSON.stringify({ head: fxBody.head, run: "ship-old", mark: "stop", tree: fxBody.tree }),
      "```",
    ].join("\n");
    expect(hasPriorLockedStop({ stops: [] }, stoppedBody)).toBe(true);

    const gateBody = evaluateDispatchGate(fxBody.repoDir, envBodyOn, {
      kind: "plan",
      nextStep: "stop",
      pass: 2,
      last: "full",
      blockingOpen: true,
      base: "main",
      prBody: stoppedBody,
    });
    expect(gateBody!.allowed).toBe(false);
    expect(gateBody!.lines.some((l) => l.includes("prior_r171_stop_locked"))).toBe(true);
  });

  test("Pilot ON: allows converging R3, Captain-authorized R4, hard-stops after R4, and rolls back instantaneously", () => {
    const fx = makeFixtureRepo("feat/converging-pilot");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" };

    // Round 2 converging -> autonomous R3
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, makeTwoCompletedRounds(fx.head, fx.tree));
    writeConvergenceState(envOn, fx.slug, fx.branch, mkConvergingInput(fx.head, fx.tree, 2));

    const gateR3 = evaluateDispatchGate(fx.repoDir, envOn, {
      kind: "pass",
      nextStep: "full",
      pass: 2,
      last: "full",
      blockingOpen: true,
      base: "main",
    });
    expect(gateR3!.allowed).toBe(true);
    expect(gateR3!.mode).toBe("convergence-pilot");
    expect(gateR3!.convergence?.decision).toBe("allow_autonomous_r3");
    expect(gateR3!.convergence?.next_allowed_round).toBe(3);
    expect(gateR3!.convergence?.can_ship).toBe(false);

    // Instant rollback via GSTACK_REVIEW_CONVERGENCE_ROLLBACK=1
    const gateRollbackEnv = evaluateDispatchGate(fx.repoDir, { ...envOn, [CONVERGENCE_ROLLBACK_ENV]: "1" }, {
      kind: "pass",
      nextStep: "full",
      pass: 2,
      last: "full",
      blockingOpen: true,
      base: "main",
    });
    expect(gateRollbackEnv!.allowed).toBe(false);
    expect(gateRollbackEnv!.mode).toBe("blocked");
    expect(gateRollbackEnv!.convergence?.decision).toBe("stop_rollback_active");

    // Round 3 converging with Captain R4 authorization -> allow_captain_r4
    const r3Rounds: BranchRoundLedger["rounds"] = [
      ...makeTwoCompletedRounds(fx.head, fx.tree),
      {
        id: "r3",
        round_kind: "full",
        source: "dispatch",
        head: fx.head,
        tree: fx.tree,
        started_at: new Date(Date.now() - 3 * 60_000).toISOString(),
        completed_at: new Date(Date.now() - 2 * 60_000).toISOString(),
        status: "issues_found",
        blocking_open: ["app.ts:4:bug"],
        evidence_paths: [],
      },
    ];
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, r3Rounds);
    writeConvergenceState(envOn, fx.slug, fx.branch, mkConvergingInput(fx.head, fx.tree, 3));

    // Self-forged JSON captain_authorization WITHOUT gstack-approvals record must fail closed (recoverable)
    const gateR4Unverified = evaluateDispatchGate(fx.repoDir, envOn, {
      kind: "pass",
      nextStep: "full",
      pass: 3,
      last: "full",
      blockingOpen: true,
      base: "main",
    });
    expect(gateR4Unverified!.allowed).toBe(false);
    expect(gateR4Unverified!.recoverablePilotRefusal).toBe(true);
    expect(gateR4Unverified!.convergence?.stop_reasons).toContain("missing_r4_captain_authorization");

    // Gstack self-actor approval record must also be rejected
    const loc = locate({ cwd: fx.repoDir, branch: fx.branch, env: envOn });
    if ("code" in loc) throw new Error(loc.message);
    const selfRow = buildRow({
      ask: "Authorize round 4",
      words: "self-approved",
      by: "gstack",
      scope: `convergence_r4 ${fx.head}`,
      outcome: "approved",
    }, fx.branch);
    if ("code" in selfRow) throw new Error(selfRow.message);
    appendRows(loc, [selfRow]);
    const gateR4SelfActor = evaluateDispatchGate(fx.repoDir, envOn, {
      kind: "pass",
      nextStep: "full",
      pass: 3,
      last: "full",
      blockingOpen: true,
      base: "main",
    });
    expect(gateR4SelfActor!.allowed).toBe(false);

    // Genuine non-gstack Captain approval record in gstack-approvals unlocks R4
    const capRow = buildRow({
      ask: "Authorize bounded round 4",
      words: "Approved bounded round 4 on converging low defect",
      by: "maintainer-alpha",
      scope: `convergence_r4 ${fx.head}`,
      outcome: "approved",
    }, fx.branch);
    if ("code" in capRow) throw new Error(capRow.message);
    appendRows(loc, [capRow]);
    const gateR4 = evaluateDispatchGate(fx.repoDir, envOn, {
      kind: "pass",
      nextStep: "full",
      pass: 3,
      last: "full",
      blockingOpen: true,
      base: "main",
    });
    expect(gateR4!.allowed).toBe(true);
    expect(gateR4!.mode).toBe("convergence-pilot");
    expect(gateR4!.convergence?.decision).toBe("allow_captain_r4");
    expect(gateR4!.convergence?.next_allowed_round).toBe(4);
    expect(gateR4!.convergence?.can_ship).toBe(false);

    // Round 4 open blockers -> hard_stop_after_r4 (zero R5 even with R5 authorization)
    const r4Rounds: BranchRoundLedger["rounds"] = [
      ...r3Rounds,
      {
        id: "r4",
        round_kind: "full",
        source: "dispatch",
        head: fx.head,
        tree: fx.tree,
        started_at: new Date(Date.now() - 90_000).toISOString(),
        completed_at: new Date(Date.now() - 30_000).toISOString(),
        status: "issues_found",
        blocking_open: ["app.ts:4:bug"],
        evidence_paths: [],
      },
    ];
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, r4Rounds);
    writeConvergenceState(envOn, fx.slug, fx.branch, mkConvergingInput(fx.head, fx.tree, 4));

    const gateR5 = evaluateDispatchGate(fx.repoDir, envOn, {
      kind: "pass",
      nextStep: "full",
      pass: 4,
      last: "full",
      blockingOpen: true,
      base: "main",
    });
    expect(gateR5!.allowed).toBe(false);
    expect(gateR5!.mode).toBe("blocked");
    expect(gateR5!.lines.some((l) => l.includes("hard_stop_after_r4"))).toBe(true);
  });

  test("Pilot ON fails closed on missing state, symlink state, in-progress round, dirty tree, round mismatch, future clock, and inflated ceilings", () => {
    const fx = makeFixtureRepo("feat/fail-closed");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" };
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, makeTwoCompletedRounds(fx.head, fx.tree));

    const summary = readBranchRoundSummary(fx.repoDir, envOn)!;
    const ledger = readBranchRoundLedger(summary.file, summary.branch, summary.slug);

    // 1. Missing state file
    expect(evaluateBranchConvergencePilot(fx.repoDir, envOn, summary, ledger).allowContinue).toBe(false);

    // 2. Symlink state file rejected
    const targetOutside = path.join(os.tmpdir(), `outside-state-${Date.now()}.json`);
    fs.writeFileSync(targetOutside, JSON.stringify(mkConvergingInput(fx.head, fx.tree, 2)));
    const stateFile = convergenceStatePath(envOn, fx.slug, fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.symlinkSync(targetOutside, stateFile);
    expect(evaluateBranchConvergencePilot(fx.repoDir, envOn, summary, ledger).allowContinue).toBe(false);
    fs.unlinkSync(stateFile);
    fs.unlinkSync(targetOutside);

    // 3. Future decision timestamp rejected (anti-hindsight)
    const futureInput = mkConvergingInput(fx.head, fx.tree, 2, {
      decision_timestamp_utc: "2099-01-01T00:00:00.000Z",
    });
    const futureRes = evaluateBranchConvergencePilot(fx.repoDir, envOn, summary, ledger, { convergenceInput: futureInput });
    expect(futureRes.allowContinue).toBe(false);
    expect(futureRes.reason).toContain("anti_hindsight_violation");

    // 4. Round-count mismatch (3-round JSON claiming R4 when ledger has only 2 rounds)
    const jumpInput = mkConvergingInput(fx.head, fx.tree, 3);
    const jumpRes = evaluateBranchConvergencePilot(fx.repoDir, envOn, summary, ledger, { convergenceInput: jumpInput });
    expect(jumpRes.allowContinue).toBe(false);
    expect(jumpRes.reason).toContain("counter_reset_detected");

    // 5. Inflated JSON cost ceiling ($99,999) clamped to policy default ($150)
    const overCostInput = mkConvergingInput(fx.head, fx.tree, 2, {
      pilot_config: buildPilotPolicyConfig({ pilot_enabled: true, max_cumulative_cost_usd: 99_999 }),
    });
    overCostInput.lineage.current_pr_review_cost_usd = 100;
    overCostInput.lineage.current_pr_implementation_cost_usd = 80;
    const clampedRes = evaluateBranchConvergencePilot(fx.repoDir, envOn, summary, ledger, { convergenceInput: overCostInput });
    expect(clampedRes.allowContinue).toBe(false);
    expect(clampedRes.decision?.decision).toBe("stop_objective_cost_ceiling");

    // 6. In-progress round fails closed
    const inProgRounds = makeTwoCompletedRounds(fx.head, fx.tree);
    inProgRounds[1]!.status = "in_progress";
    delete inProgRounds[1]!.completed_at;
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, inProgRounds);
    const inProgSummary = readBranchRoundSummary(fx.repoDir, envOn)!;
    const inProgLedger = readBranchRoundLedger(inProgSummary.file, inProgSummary.branch, inProgSummary.slug);
    const inProgRes = evaluateBranchConvergencePilot(fx.repoDir, envOn, inProgSummary, inProgLedger, {
      convergenceInput: mkConvergingInput(fx.head, fx.tree, 2),
    });
    expect(inProgRes.allowContinue).toBe(false);
    expect(inProgRes.reason).toContain("in_progress_round_incomplete");

    // 7. Dirty working tree fails closed
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, makeTwoCompletedRounds(fx.head, fx.tree));
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const dirty = true;\n");
    const dirtySummary = readBranchRoundSummary(fx.repoDir, envOn)!;
    const dirtyLedger = readBranchRoundLedger(dirtySummary.file, dirtySummary.branch, dirtySummary.slug);
    const dirtyRes = evaluateBranchConvergencePilot(fx.repoDir, envOn, dirtySummary, dirtyLedger, {
      convergenceInput: mkConvergingInput(fx.head, fx.tree, 2),
    });
    expect(dirtyRes.allowContinue).toBe(false);
    expect(dirtyRes.reason).toContain("dirty_working_tree");
  });
});

describe("review-convergence-shadow: unconditional read-only telemetry & dual timing clocks", () => {
  test("preserves separate cumulative wall-clock and active execution clocks without resetting objective age, including ordinary 1-round clean merges", () => {
    const fx = makeFixtureRepo("feat/shadow-clocks");

    // Ordinary 1-round clean merge (Default-OFF, NO convergence state file)
    const r1Only: BranchRoundLedger["rounds"] = [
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
    ];
    writeLedgerRounds(fx.repoDir, fx.env, fx.branch, fx.slug, r1Only);
    const s1 = readBranchRoundSummary(fx.repoDir, fx.env)!;
    const l1 = readBranchRoundLedger(s1.file, s1.branch, s1.slug);
    const t1 = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: s1,
      ledger: l1,
      eventKind: "plan",
      nextStep: "done",
      standingAllowed: true,
      standingMode: "non-round",
      prNumber: 77,
      nowMs: Date.parse("2026-12-10T10:05:00.000Z"),
    });
    expect(t1).not.toBeNull();
    expect(t1!.shadow_only).toBe(true);
    expect(t1!.non_mutating).toBe(true);
    expect(t1!.lineage.pr_number).toBe(77);
    expect(t1!.lineage.attempt_index).toBe(1);
    expect(t1!.lineage.round_index).toBe(1);
    expect(t1!.lineage.prior_stop_locked).toBe(false);
    expect(t1!.cost.observed).toBe(false);
    expect(t1!.cost.decision_point_cumulative_list_usd).toBeNull();
    expect(t1!.cost.decision_point_cumulative_charged_usd).toBeNull();
    expect(t1!.outcome_accounting.soak_maturity).toBe("in_progress");
    expect(t1!.timing.objective_started_at_utc).toBe("2026-12-10T10:00:00.000Z");
    expect(t1!.timing.wall_clock_elapsed_ms).toBe(300_000);
    expect(t1!.timing.active_execution_ms).toBe(300_000);

    // Round 2 happens after 3 hours of idle wait (13:05 -> 13:11 = 6m active)
    writeLedgerRounds(fx.repoDir, fx.env, fx.branch, fx.slug, makeTwoCompletedRounds(fx.head, fx.tree, true));
    const s2 = readBranchRoundSummary(fx.repoDir, fx.env)!;
    const l2 = readBranchRoundLedger(s2.file, s2.branch, s2.slug);
    const envWithMeta = {
      ...fx.env,
      GSTACK_OBJECTIVE_LIST_COST_USD: "14.5",
      GSTACK_OBJECTIVE_CHARGED_COST_USD: "0.42",
      GSTACK_THREAD_ID: "thread-abc",
      GSTACK_MULTI_PR_SHARED_THREAD: "0",
    };
    const t2 = recordShadowConvergenceTelemetry(fx.repoDir, envWithMeta, {
      summary: s2,
      ledger: l2,
      eventKind: "plan",
      nextStep: "stop",
      standingAllowed: false,
      standingMode: "blocked",
      prNumber: 77,
      nowMs: Date.parse("2026-12-10T13:11:00.000Z"),
    });
    expect(t2).not.toBeNull();
    // Objective start age NEVER resets; wall-clock = 3h 11m = 11,460,000ms; active = 5m + 6m = 660,000ms
    expect(t2!.timing.objective_started_at_utc).toBe("2026-12-10T10:00:00.000Z");
    expect(t2!.timing.wall_clock_elapsed_ms).toBe(11_460_000);
    expect(t2!.timing.active_execution_ms).toBe(660_000);
    expect(t2!.timing.cumulative_wall_clock_hours).toBeCloseTo(3.183333, 5);
    expect(t2!.timing.cumulative_active_execution_hours).toBeCloseTo(0.183333, 5);
    expect(t2!.cost.observed).toBe(true);
    expect(t2!.cost.decision_point_cumulative_list_usd).toBe(14.5);
    expect(t2!.cost.decision_point_cumulative_charged_usd).toBe(0.42);
    expect(t2!.lineage.thread_id).toBe("thread-abc");
    expect(t2!.lineage.multi_pr_shared_thread).toBe(false);

    // Explicit recordBranchStop also records shadow telemetry without error
    const stopRes = recordBranchStop(fx.repoDir, fx.env, {
      run: "ship-test",
      head: fx.head,
      tree: fx.tree,
      passes: 2,
      unresolvedBlockers: ["app.ts:3:bug"],
    });
    expect(stopRes.ok).toBe(true);
    const allShadows = readShadowEntries(fx.env, fx.slug, fx.branch);
    expect(allShadows.length).toBe(3);
    expect(allShadows[2]!.event_kind).toBe("stop");
    expect(allShadows[2]!.lineage.prior_stop_locked).toBe(true);
  });

  test("unwritable or symlinked shadow file never throws or alters dispatch decisions", () => {
    const fx = makeFixtureRepo("feat/shadow-safe");
    writeLedgerRounds(fx.repoDir, fx.env, fx.branch, fx.slug, makeTwoCompletedRounds(fx.head, fx.tree));
    const shadowFile = convergenceShadowPath(fx.env, fx.slug, fx.branch);
    fs.mkdirSync(path.dirname(shadowFile), { recursive: true });
    fs.symlinkSync("/nonexistent/target/shadow.jsonl", shadowFile);

    const gate = evaluateDispatchGate(fx.repoDir, fx.env, {
      kind: "plan",
      nextStep: "stop",
      pass: 2,
      last: "full",
      blockingOpen: true,
      base: "main",
    });
    expect(gate).not.toBeNull();
    expect(gate!.allowed).toBe(false);
    expect(gate!.mode).toBe("blocked");
  });
});

describe.skipIf(process.platform === "win32")("bin/gstack-review-plan real decision-path CLI integration", () => {
  test("Default-OFF CLI output is byte-for-byte identical with vs without converging state, while Pilot ON unlocks R3 full pass and blocks prior-stopped branches", () => {
    const fx = makeFixtureRepo("feat/cli-plan-pilot");

    // 1. Ordinary Pass 1 clean run emits shadow telemetry unconditionally
    const p1 = spawnSync(REVIEW_PLAN_BIN, ["--base", "main", "--pass", "0", "--last", "none", "--json"], {
      cwd: fx.repoDir,
      encoding: "utf8",
      timeout: 30_000,
      env: fx.env,
    });
    expect(p1.status).toBe(0);
    const p1Json = JSON.parse(p1.stdout ?? "{}") as { next: { step: string }; convergence_pilot?: unknown };
    expect(p1Json.next.step).toBe("full");
    expect(p1Json.convergence_pilot).toBeUndefined();
    expect(readShadowEntries(fx.env, fx.slug, fx.branch).length).toBeGreaterThanOrEqual(1);

    // 2. At Pass 2 with open blockers: Default-OFF gives identical stop output with or without convergence state
    writeLedgerRounds(fx.repoDir, fx.env, fx.branch, fx.slug, makeTwoCompletedRounds(fx.head, fx.tree));
    const offNoState = spawnSync(
      REVIEW_PLAN_BIN,
      ["--base", "main", "--pass", "2", "--last", "full", "--blocking-open", "--json"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000, env: { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "0" } },
    );
    expect(offNoState.status).toBe(0);

    writeConvergenceState(fx.env, fx.slug, fx.branch, mkConvergingInput(fx.head, fx.tree, 2));
    const offWithState = spawnSync(
      REVIEW_PLAN_BIN,
      ["--base", "main", "--pass", "2", "--last", "full", "--blocking-open", "--json"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000, env: { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "0" } },
    );
    expect(offWithState.status).toBe(0);
    expect(offWithState.stdout).toBe(offNoState.stdout);
    const offJson = JSON.parse(offWithState.stdout ?? "{}") as {
      next: { step: string };
      dispatches: unknown[];
      branch_round_cap: { blocked: boolean; mode: string };
      convergence_pilot?: unknown;
    };
    expect(offJson.next.step).toBe("stop");
    expect(offJson.dispatches).toEqual([]);
    expect(offJson.branch_round_cap.blocked).toBe(true);
    expect(offJson.convergence_pilot).toBeUndefined();

    // 3. Pilot ON with valid converging R2 state upgrades plan to full R3 with dispatches
    const onConverging = spawnSync(
      REVIEW_PLAN_BIN,
      ["--base", "main", "--pass", "2", "--last", "full", "--blocking-open", "--json"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000, env: { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" } },
    );
    expect(onConverging.status).toBe(0);
    const onJson = JSON.parse(onConverging.stdout ?? "{}") as {
      next: { step: string; reason: string };
      dispatches: unknown[];
      branch_round_cap: { blocked: boolean; mode: string };
      convergence_pilot?: { decision: string; next_allowed_round: number; can_ship: boolean };
    };
    expect(onJson.next.step).toBe("full");
    expect(onJson.dispatches.length).toBeGreaterThan(0);
    expect(onJson.branch_round_cap.blocked).toBe(false);
    expect(onJson.branch_round_cap.mode).toBe("convergence-pilot");
    expect(onJson.convergence_pilot?.decision).toBe("allow_autonomous_r3");
    expect(onJson.convergence_pilot?.next_allowed_round).toBe(3);
    expect(onJson.convergence_pilot?.can_ship).toBe(false);

    // 4. Prior stopped branch remains hard-stopped even with Pilot ON
    recordBranchStop(fx.repoDir, fx.env, {
      run: "ship-stopped",
      head: fx.head,
      tree: fx.tree,
      passes: 2,
      unresolvedBlockers: ["app.ts:3:bug"],
    });
    const onAfterStop = spawnSync(
      REVIEW_PLAN_BIN,
      ["--base", "main", "--pass", "2", "--last", "full", "--blocking-open", "--json"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000, env: { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" } },
    );
    expect(onAfterStop.status).toBe(0);
    const stoppedJson = JSON.parse(onAfterStop.stdout ?? "{}") as {
      next: { step: string };
      dispatches: unknown[];
      branch_round_cap: { blocked: boolean; lines: string[] };
    };
    expect(stoppedJson.next.step).toBe("stop");
    expect(stoppedJson.dispatches).toEqual([]);
    expect(stoppedJson.branch_round_cap.blocked).toBe(true);
    expect(stoppedJson.branch_round_cap.lines.some((l) => l.includes("prior_r171_stop_locked"))).toBe(true);
  }, 30_000);

  test("Post-fix R2(H2)->Fix(H3)->R3 transition, external PR stop lock, successor wall-time non-double-count, recoverable refusal non-poisoning, and gate-class CLI voices preservation", () => {
    const fx = makeFixtureRepo("feat/pass1-hardening");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" };

    // 1. Read-only evaluateDispatchGate on empty stateRoot never creates projects/
    const emptyState = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-empty-shadow-"));
    tempDirs.push(emptyState);
    const emptyEnv = { ...fx.env, GSTACK_STATE_ROOT: emptyState, GSTACK_PROJECT_SLUG: undefined };
    const gateEmpty = evaluateDispatchGate(fx.repoDir, emptyEnv, { kind: "plan", nextStep: "full", pass: 0, last: "none", base: "main" });
    expect(gateEmpty?.allowed).toBe(true);
    expect(fs.readdirSync(emptyState)).toEqual([]);

    // 2. Post-fix commit transition: R1@H1, R2@H2, then author commits fix H3 (H2 is ancestor of H3)
    const h1 = fx.head;
    const t1 = fx.tree;
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 3;\n");
    git(fx.repoDir, ["add", "."]);
    git(fx.repoDir, ["commit", "-m", "round 2 commit"]);
    const h2 = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const t2 = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 4;\n");
    git(fx.repoDir, ["add", "."]);
    git(fx.repoDir, ["commit", "-m", "round 3 fix commit"]);
    const h3 = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const t3 = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();

    const r1r2: BranchRoundLedger["rounds"] = [
      { id: "r1", round_kind: "full", source: "dispatch", head: h1, tree: t1, started_at: new Date(Date.now() - 10 * 60_000).toISOString(), completed_at: new Date(Date.now() - 8 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:1:bug"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: h2, tree: t2, started_at: new Date(Date.now() - 5 * 60_000).toISOString(), completed_at: new Date(Date.now() - 3 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:2:bug"], evidence_paths: [] },
    ];
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, r1r2);

    const postFixState = mkConvergingInput(h2, t2, 2);
    postFixState.rounds[0]!.evaluated_head_sha = h1;
    postFixState.rounds[0]!.evaluated_tree_sha = t1;
    for (const f of postFixState.rounds[0]!.findings) if (f.evidence) f.evidence.revision_sha = h1;
    postFixState.current_head_sha = h3;
    postFixState.current_tree_sha = t3;
    writeConvergenceState(envOn, fx.slug, fx.branch, postFixState);

    // 2a. Poisoned 100h-old shadow file must NOT affect live pilot wall-clock decision (non-mutating shadow!)
    const shadowFile = convergenceShadowPath(envOn, fx.slug, fx.branch);
    fs.mkdirSync(path.dirname(shadowFile), { recursive: true });
    fs.writeFileSync(shadowFile, JSON.stringify({ timing: { objective_started_at_utc: "2020-01-01T00:00:00.000Z", wall_clock_elapsed_ms: 999_999_999, active_execution_ms: 0 } }) + "\n");

    const gatePostFix = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 2, last: "full", blockingOpen: false, base: "main" });
    expect(gatePostFix!.allowed).toBe(true);
    expect(gatePostFix!.mode).toBe("convergence-pilot");
    expect(gatePostFix!.convergence?.decision).toBe("allow_autonomous_r3");
    expect(gatePostFix!.convergence?.can_ship).toBe(false);

    // 2b. Forged state where rounds[1].evaluated_head_sha != ledger.rounds[1].head fails closed
    const forgedHeadState = structuredClone(postFixState);
    forgedHeadState.rounds[1]!.evaluated_head_sha = h3;
    forgedHeadState.rounds[1]!.evaluated_tree_sha = t3;
    for (const f of forgedHeadState.rounds[1]!.findings) if (f.evidence) f.evidence.revision_sha = h3;
    const summaryCur = readBranchRoundSummary(fx.repoDir, envOn)!;
    const ledgerCur = readBranchRoundLedger(summaryCur.file, summaryCur.branch, summaryCur.slug);
    const forgedRes = evaluateBranchConvergencePilot(fx.repoDir, envOn, summaryCur, ledgerCur, { convergenceInput: forgedHeadState });
    expect(forgedRes.allowContinue).toBe(false);
    expect(forgedRes.reason).toContain("stale_revision_sha");

    // 2c. Live cost clamping: round costs summing over $150 fail closed even if lineage claims $5
    const underCostState = structuredClone(postFixState);
    underCostState.lineage.current_pr_review_cost_usd = 5;
    underCostState.lineage.current_pr_implementation_cost_usd = 5;
    underCostState.rounds[0]!.round_review_cost_usd = 90;
    underCostState.rounds[1]!.round_review_cost_usd = 80;
    const underCostRes = evaluateBranchConvergencePilot(fx.repoDir, envOn, summaryCur, ledgerCur, { convergenceInput: underCostState });
    expect(underCostRes.allowContinue).toBe(false);
    expect(underCostRes.decision?.decision).toBe("stop_objective_cost_ceiling");

    // 2d. Successor PR predecessor wall-time is NOT double-counted (6h pred + 5m current = 6.08h < 12h)
    const nowMs = Date.now();
    const succState = structuredClone(postFixState);
    succState.decision_timestamp_utc = new Date(nowMs).toISOString();
    succState.lineage.objective_started_at_utc = new Date(nowMs - (6 * 3600 + 300) * 1000).toISOString();
    succState.lineage.current_pr_elapsed_wall_seconds = 300;
    succState.lineage.supersedes_ref = "demo/repo#42";
    succState.lineage.material_redesign_declared = true;
    succState.lineage.material_redesign_rationale = "Separated local state";
    succState.lineage.architectural_delta_summary = "Isolated pilot module";
    succState.lineage.inherited_reproducers = ["test/repro.test.ts"];
    succState.lineage.predecessor_attempts = [
      {
        pr_ref: "demo/repo#42",
        head_sha: "0000000000000000000000000000000000000042",
        rounds_used: 2,
        elapsed_wall_seconds: 6 * 3600,
        review_cost_usd: 10,
        implementation_cost_usd: 10,
        disposition: "implementation_rejected",
        preserved_reproducers: ["test/repro.test.ts"],
        stopped_at_utc: new Date(nowMs - 600 * 1000).toISOString(),
      },
    ];
    const succRes = evaluateBranchConvergencePilot(fx.repoDir, envOn, summaryCur, ledgerCur, { convergenceInput: succState, nowMs });
    expect(succRes.allowContinue).toBe(true);
    expect(succRes.decision!.objective_totals.objective_elapsed_hours).toBeLessThan(7);

    // 2e. Malformed nested JSON fails closed cleanly without throwing
    const badNested = { ...postFixState, rounds: [{ ...postFixState.rounds[0], findings: "not-an-array" }] };
    expect(isStructurallyValidInput(badNested)).toBe(false);
    const badRes = evaluateBranchConvergencePilot(fx.repoDir, envOn, summaryCur, ledgerCur, { convergenceInput: badNested as unknown as DecisionPointInput });
    expect(badRes.allowContinue).toBe(false);

    // 2f. Recoverable pilot refusal (dirty tree) does NOT permanently poison ledger.stops via recordDispatchedRound
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const dirtyTmp = true;\n");
    const dirtyOut = path.join(fx.stateRoot, "r3-dirty");
    const dirtyDisp = recordDispatchedRound(fx.repoDir, envOn, {
      out: dirtyOut, passId: "p3", ledger: path.join(dirtyOut, "review-ledger.jsonl"), merged: path.join(dirtyOut, "merged.jsonl"), base: "main", nextStep: "full", pass: 2, last: "full",
    });
    expect(dirtyDisp.ok).toBe(false);
    expect(dirtyDisp.gate.recoverablePilotRefusal).toBe(true);
    expect(readBranchRoundLedger(summaryCur.file, fx.branch, fx.slug).stops.length).toBe(0);
    // Clean tree -> immediately recovers and admits R3 via recordDispatchedRound!
    git(fx.repoDir, ["checkout", "--", "app.ts"]);
    const r3Out = path.join(fx.stateRoot, "r3-admitted");
    const r3Disp = recordDispatchedRound(fx.repoDir, envOn, {
      out: r3Out, passId: "p3", ledger: path.join(r3Out, "review-ledger.jsonl"), merged: path.join(r3Out, "merged.jsonl"), base: "main", nextStep: "full", pass: 2, last: "full",
    });
    expect(r3Disp.ok).toBe(true);
    expect(r3Disp.gate.mode).toBe("convergence-pilot");
    expect(readBranchRoundLedger(summaryCur.file, fx.branch, fx.slug).rounds.length).toBe(3);

    // 2g. Incomplete admitted R3 retries in place (retry-incomplete) when Pilot ON without consuming R4
    fs.mkdirSync(r3Out, { recursive: true });
    fs.writeFileSync(path.join(r3Out, "pass-manifest.json"), JSON.stringify({ pass: "p3", out: r3Out, ledger: path.join(r3Out, "review-ledger.jsonl"), diff_base: "main", readers: [{ reader: "specialist", stage: "specialists", state: "failed" }] }));
    fs.writeFileSync(path.join(r3Out, "review-ledger.jsonl"), JSON.stringify({ event: "rendered", reader: "specialist" }) + "\n");
    const retryGate = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 2, last: "full", base: "main" });
    expect(retryGate!.allowed).toBe(true);
    expect(retryGate!.mode).toBe("retry-incomplete");

    // 3. External PR stop receipt persists external_prior_stop_locked on fresh checkout -> permanently blocks Pilot ON
    const fxFresh = makeFixtureRepo("feat/fresh-stopped");
    const envFreshOn = { ...fxFresh.env, [CONVERGENCE_TOGGLE_ENV]: "1" };
    recordExternalPrHistory(fxFresh.repoDir, envFreshOn, { priorRounds: 2, priorFull: 2, unmatchedRounds: 2, unmatchedFull: 2, hasStopMark: true });
    writeConvergenceState(envFreshOn, fxFresh.slug, fxFresh.branch, mkConvergingInput(fxFresh.head, fxFresh.tree, 2));
    const freshGate = evaluateDispatchGate(fxFresh.repoDir, envFreshOn, { kind: "pass", nextStep: "full", pass: 2, last: "full", blockingOpen: true, base: "main" });
    expect(freshGate!.allowed).toBe(false);
    expect(freshGate!.lines.some((l) => l.includes("prior_r171_stop_locked"))).toBe(true);

    // Also prove reconcileExternalPrHistoryFromBody propagates mark:"stop"
    const fxBody = makeFixtureRepo("feat/body-stopped");
    const envBodyOn = { ...fxBody.env, [CONVERGENCE_TOGGLE_ENV]: "1" };
    writeLedgerRounds(fxBody.repoDir, envBodyOn, fxBody.branch, fxBody.slug, makeTwoCompletedRounds(fxBody.head, fxBody.tree));
    const stopBody = ["```gstack-receipt-runs", JSON.stringify({ run: "prior-stop", mark: "stop", head: fxBody.head, tree: fxBody.tree, passes: 2, at: "2026-12-10T00:00:00Z" }), "```"].join("\n");
    const recRes = reconcileExternalPrHistoryFromBody(fxBody.repoDir, envBodyOn, stopBody);
    expect(recRes.ok).toBe(true);
    const bodyLoc = branchRoundsPath(fxBody.repoDir, envBodyOn, fxBody.branch);
    expect(readBranchRoundLedger(bodyLoc.file, fxBody.branch, fxBody.slug).external_prior_stop_locked).toBe(true);

    // 4. parseReviewLogMeta ignores non-ship /plan-eng-review timestamps
    const logFile = path.join(fx.stateRoot, "sample-reviews.jsonl");
    fs.writeFileSync(logFile, [
      JSON.stringify({ skill: "plan-eng-review", via: "manual", timestamp: "2020-01-01T00:00:00.000Z" }),
      JSON.stringify({ skill: "review", via: "ship", timestamp: "2026-12-14T12:00:00.000Z", findings: [{ severity: "high", action: "open" }] }),
    ].join("\n") + "\n");
    const meta = parseReviewLogMeta(logFile);
    expect(meta.earliestTsMs).toBe(Date.parse("2026-12-14T12:00:00.000Z"));
    expect(meta.counts.high).toBe(1);

    // 5. Shadow rotation preserves monotonic earliestStartMs/maxWallMs/maxActiveMs via sidecar
    const fxRot = makeFixtureRepo("feat/shadow-rot");
    writeLedgerRounds(fxRot.repoDir, fxRot.env, fxRot.branch, fxRot.slug, makeTwoCompletedRounds(fxRot.head, fxRot.tree, true));
    const sRot = readBranchRoundSummary(fxRot.repoDir, fxRot.env)!;
    const lRot = readBranchRoundLedger(sRot.file, sRot.branch, sRot.slug);
    const rotFile = convergenceShadowPath(fxRot.env, fxRot.slug, fxRot.branch);
    fs.mkdirSync(path.dirname(rotFile), { recursive: true });
    const seedLine = JSON.stringify({ timing: { objective_started_at_utc: "2026-12-01T00:00:00.000Z", wall_clock_elapsed_ms: 5_000_000, active_execution_ms: 900_000 } }) + "\n";
    fs.writeFileSync(rotFile, seedLine + " ".repeat(2 * 1024 * 1024) + "\n");
    const rotEntry = recordShadowConvergenceTelemetry(fxRot.repoDir, fxRot.env, {
      summary: sRot, ledger: lRot, eventKind: "plan", nextStep: "stop", standingAllowed: false, standingMode: "blocked", nowMs: Date.parse("2026-12-10T14:00:00.000Z"),
    });
    expect(rotEntry).not.toBeNull();
    expect(fs.existsSync(`${rotFile}.1`)).toBe(true);
    const postRotSummary = readPriorShadowSummary(rotFile, fxRot.stateRoot);
    expect(postRotSummary.earliestStartMs).toBe(Date.parse("2026-12-01T00:00:00.000Z"));
    expect(postRotSummary.maxActiveMs).toBeGreaterThanOrEqual(900_000);

    // 6. Gate-class CLI: Pilot ON never bypasses R2 Step 11 voices on H2, AND unlocks R3 on post-fix H3 with --fixed-blocking
    const fxGate = makeFixtureRepo("feat/gate-cli");
    const envGateOn = { ...fxGate.env, [CONVERGENCE_TOGGLE_ENV]: "1" };
    fs.mkdirSync(path.join(fxGate.repoDir, "lib"), { recursive: true });
    fs.writeFileSync(path.join(fxGate.repoDir, "lib", "ship-policy.ts"), "export const gateCheck = 1;\n");
    git(fxGate.repoDir, ["add", "."]);
    git(fxGate.repoDir, ["commit", "-m", "gate r2 commit"]);
    const gh2 = git(fxGate.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const gt2 = git(fxGate.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();
    writeLedgerRounds(fxGate.repoDir, envGateOn, fxGate.branch, fxGate.slug, [
      { id: "gr1", round_kind: "full", source: "dispatch", head: fxGate.head, tree: fxGate.tree, started_at: new Date(Date.now() - 8 * 60_000).toISOString(), completed_at: new Date(Date.now() - 6 * 60_000).toISOString(), status: "issues_found", blocking_open: ["lib/ship-policy.ts:1:bug"], evidence_paths: [] },
      { id: "gr2", round_kind: "full", source: "dispatch", head: gh2, tree: gt2, started_at: new Date(Date.now() - 4 * 60_000).toISOString(), completed_at: new Date(Date.now() - 2 * 60_000).toISOString(), status: "issues_found", blocking_open: ["lib/ship-policy.ts:1:bug"], evidence_paths: [] },
    ]);
    const gateConv = mkConvergingInput(gh2, gt2, 2);
    gateConv.rounds[0]!.evaluated_head_sha = fxGate.head;
    gateConv.rounds[0]!.evaluated_tree_sha = fxGate.tree;
    for (const f of gateConv.rounds[0]!.findings) if (f.evidence) f.evidence.revision_sha = fxGate.head;
    writeConvergenceState(envGateOn, fxGate.slug, fxGate.branch, gateConv);

    // 6a. On H2 (Step 9 already ran on H2, no Step 11 voice yet): MUST keep NEXT: voices!
    const onH2Voices = spawnSync(
      REVIEW_PLAN_BIN,
      ["--base", "main", "--pass", "2", "--last", "full", "--blocking-open", "--declare-risk", "policy", "--json"],
      { cwd: fxGate.repoDir, encoding: "utf8", timeout: 30_000, env: envGateOn },
    );
    expect(onH2Voices.status).toBe(0);
    const h2Json = JSON.parse(onH2Voices.stdout ?? "{}") as { next: { step: string } };
    expect(h2Json.next.step).toBe("voices");

    // 6b. Commit R3 fix H3 (no Step 9 on H3 yet) with --fixed-blocking: Pilot ON upgrades to NEXT: full!
    fs.writeFileSync(path.join(fxGate.repoDir, "lib", "ship-policy.ts"), "export const gateCheck = 2;\n");
    git(fxGate.repoDir, ["add", "."]);
    git(fxGate.repoDir, ["commit", "-m", "gate r3 fix"]);
    const onH3Full = spawnSync(
      REVIEW_PLAN_BIN,
      ["--base", "main", "--pass", "2", "--last", "full", "--fixed-blocking", "--declare-risk", "policy", "--json"],
      { cwd: fxGate.repoDir, encoding: "utf8", timeout: 30_000, env: envGateOn },
    );
    expect(onH3Full.status).toBe(0);
    const h3Json = JSON.parse(onH3Full.stdout ?? "{}") as { next: { step: string }; dispatches: unknown[]; convergence_pilot?: { decision: string; can_ship: boolean } };
    expect(h3Json.next.step).toBe("full");
    expect(h3Json.dispatches.length).toBeGreaterThan(0);
    expect(h3Json.convergence_pilot?.decision).toBe("allow_autonomous_r3");
    expect(h3Json.convergence_pilot?.can_ship).toBe(false);

    // 7. bindLiveDecisionInput always redacts ship_gates so can_ship is never true from untrusted JSON
    const boundProof = bindLiveDecisionInput(gateConv, envGateOn, summaryCur, ledgerCur, { nowMs, liveWallSeconds: 100 });
    expect(boundProof.ok).toBe(true);
    if (boundProof.ok) {
      expect(boundProof.input.ship_gates.required_ci_green).toBe(false);
      expect(boundProof.input.ship_gates.mandatory_reviews_complete).toBe(false);
    }
  }, 45_000);
});
