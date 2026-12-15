import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { appendRows, branchKey, buildRow, locate } from "../lib/approval-record";
import {
  branchRoundsPath,
  evaluateDispatchGate,
  hydrateExternalPrHistory,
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
  estimateCurrentPrWallSeconds,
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
const REVIEW_DISPATCH_BIN = path.join(REPO_ROOT, "bin", "gstack-review-dispatch");

function makeFakeGhBin(scriptBody: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-fake-gh-"));
  tempDirs.push(dir);
  const bin = path.join(dir, "gh");
  fs.writeFileSync(bin, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  return dir;
}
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
        mkFinding("app.ts:1:bug", "rc_01", "high", "open", h1),
        mkFinding("app.ts:2:bug", "rc_02", "high", "open", h1),
        mkFinding("app.ts:3:bug", "rc_03", "medium", "open", h1),
        mkFinding("app.ts:4:bug", "rc_04", "medium", "open", h1),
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
        mkFinding("app.ts:1:bug", "rc_01", "high", "verified_closed", head),
        mkFinding("app.ts:2:bug", "rc_02", "high", "verified_closed", head),
        mkFinding("app.ts:3:bug", "rc_03", "medium", "open", head),
        mkFinding("app.ts:4:bug", "rc_04", "medium", "open", head),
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
        mkFinding("app.ts:3:bug", "rc_03", "medium", "verified_closed", head),
        mkFinding("app.ts:4:bug", "rc_04", "low", "open", head),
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
      findings: [mkFinding("app.ts:4:bug", "rc_04", "low", "open", head)],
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

    // Genuine non-gstack Captain approval record in gstack-approvals (recorded before decision_timestamp_utc) unlocks R4
    const capRow = buildRow({
      ask: "Authorize bounded round 4",
      words: "Approved bounded round 4 on converging low defect",
      by: "maintainer-alpha",
      scope: `convergence_r4 ${fx.head}`,
      outcome: "approved",
    }, fx.branch, new Date(Date.now() - 15_000));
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
      { id: "r1", round_kind: "full", source: "dispatch", head: h1, tree: t1, started_at: new Date(Date.now() - 10 * 60_000).toISOString(), completed_at: new Date(Date.now() - 8 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:1:bug", "app.ts:2:bug", "app.ts:3:bug", "app.ts:4:bug"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: h2, tree: t2, started_at: new Date(Date.now() - 5 * 60_000).toISOString(), completed_at: new Date(Date.now() - 3 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:3:bug", "app.ts:4:bug"], evidence_paths: [] },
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
      { id: "gr1", round_kind: "full", source: "dispatch", head: fxGate.head, tree: fxGate.tree, started_at: new Date(Date.now() - 8 * 60_000).toISOString(), completed_at: new Date(Date.now() - 6 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:1:bug", "app.ts:3:bug"], evidence_paths: [] },
      { id: "gr2", round_kind: "full", source: "dispatch", head: gh2, tree: gt2, started_at: new Date(Date.now() - 4 * 60_000).toISOString(), completed_at: new Date(Date.now() - 2 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:3:bug"], evidence_paths: [] },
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

describe("review-convergence-pilot redesign regressions (R4 integrity, retry/resume guards, stop-lock soundness, shadow parity, hardening)", () => {
  test("R4 approval integrity: later rejected or pending row revokes earlier approval, pending!=='none' fails closed, and approval.recorded_at is bound for anti-hindsight", () => {
    const fx = makeFixtureRepo("feat/r4-integrity");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1", GSTACK_CAPY: undefined, GSTACK_APPROVALS_MIRROR: "0" };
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
    const stateR3 = mkConvergingInput(fx.head, fx.tree, 3);
    writeConvergenceState(envOn, fx.slug, fx.branch, stateR3);

    const loc = locate({ cwd: fx.repoDir, branch: fx.branch, env: envOn });
    if ("code" in loc) throw new Error(loc.message);

    // 1. Approved row with unresolved pending !== 'none' MUST NOT authorize R4
    const pendingApprove = buildRow(
      {
        ask: "Authorize round 4",
        words: "Approved conditionally",
        by: "maintainer-alpha",
        scope: `convergence_r4 ${fx.head}`,
        pending: "awaiting security review",
        outcome: "approved",
      },
      fx.branch,
      new Date(Date.now() - 20_000),
    );
    if ("code" in pendingApprove) throw new Error(pendingApprove.message);
    appendRows(loc, [pendingApprove]);
    const gPending = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" });
    expect(gPending!.allowed).toBe(false);

    // 2. Clean approved row at T1 unlocks R4, then later non-gstack rejected row at T2 revokes it
    const cleanApprove = buildRow(
      {
        ask: "Authorize round 4 clean",
        words: "Approved bounded round 4",
        by: "maintainer-alpha",
        scope: `convergence_r4 ${fx.head}`,
        pending: "none",
        outcome: "approved",
      },
      fx.branch,
      new Date(Date.now() - 15_000),
    );
    if ("code" in cleanApprove) throw new Error(cleanApprove.message);
    appendRows(loc, [cleanApprove]);
    const gApproved = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" });
    expect(gApproved!.allowed).toBe(true);
    expect(gApproved!.convergence?.decision).toBe("allow_captain_r4");

    const revokeRow = buildRow(
      {
        ask: "Revoke round 4",
        words: "Revoked after discovering scope issue",
        by: "maintainer-alpha",
        scope: `convergence_r4 ${fx.head}`,
        pending: "none",
        outcome: "rejected",
      },
      fx.branch,
      new Date(Date.now() - 5_000),
    );
    if ("code" in revokeRow) throw new Error(revokeRow.message);
    appendRows(loc, [revokeRow]);
    const gRevoked = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" });
    expect(gRevoked!.allowed).toBe(false);
    expect(gRevoked!.convergence?.stop_reasons).toContain("missing_r4_captain_authorization");

    // 3. Future-dated approval recorded_at (> nowMs) MUST fail anti-hindsight even when JSON authorized_at_utc is backdated
    const fxAh = makeFixtureRepo("feat/r4-antihindsight");
    const envAh = { ...fxAh.env, [CONVERGENCE_TOGGLE_ENV]: "1", GSTACK_CAPY: undefined, GSTACK_APPROVALS_MIRROR: "0" };
    const r3Ah: BranchRoundLedger["rounds"] = [
      ...makeTwoCompletedRounds(fxAh.head, fxAh.tree),
      {
        id: "r3",
        round_kind: "full",
        source: "dispatch",
        head: fxAh.head,
        tree: fxAh.tree,
        started_at: new Date(Date.now() - 5 * 60_000).toISOString(),
        completed_at: new Date(Date.now() - 4 * 60_000).toISOString(),
        status: "issues_found",
        blocking_open: ["app.ts:4:bug"],
        evidence_paths: [],
      },
    ];
    writeLedgerRounds(fxAh.repoDir, envAh, fxAh.branch, fxAh.slug, r3Ah);
    const decisionPast = new Date(Date.now() - 120_000).toISOString();
    const stateBackdated = mkConvergingInput(fxAh.head, fxAh.tree, 3, {
      decision_timestamp_utc: decisionPast,
    });
    stateBackdated.rounds[0]!.evaluated_at_utc = new Date(Date.now() - 300_000).toISOString();
    stateBackdated.rounds[1]!.evaluated_at_utc = new Date(Date.now() - 240_000).toISOString();
    stateBackdated.rounds[2]!.evaluated_at_utc = new Date(Date.now() - 180_000).toISOString();
    stateBackdated.captain_authorization!.authorized_at_utc = new Date(Date.now() - 150_000).toISOString();
    writeConvergenceState(envAh, fxAh.slug, fxAh.branch, stateBackdated);

    const locAh = locate({ cwd: fxAh.repoDir, branch: fxAh.branch, env: envAh });
    if ("code" in locAh) throw new Error(locAh.message);
    const laterApprove = buildRow(
      {
        ask: "Authorize round 4 after decision timestamp",
        words: "Approved later",
        by: "maintainer-alpha",
        scope: `convergence_r4 ${fxAh.head}`,
        pending: "none",
        outcome: "approved",
      },
      fxAh.branch,
      new Date(Date.now() + 60_000),
    );
    if ("code" in laterApprove) throw new Error(laterApprove.message);
    appendRows(locAh, [laterApprove]);

    const gBackdated = evaluateDispatchGate(fxAh.repoDir, envAh, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" });
    expect(gBackdated!.allowed).toBe(false);
    expect(gBackdated!.lines.some((l) => l.includes("anti_hindsight_violation"))).toBe(true);
  });

  test("R4 ancestor-head approval MUST NOT authorize a newer unreviewed head commit", () => {
    const fx = makeFixtureRepo("feat/r4-live-head");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1", GSTACK_CAPY: undefined, GSTACK_APPROVALS_MIRROR: "0" };
    const h1 = fx.head;
    const t1 = fx.tree;
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 3;\n");
    git(fx.repoDir, ["add", "."]);
    git(fx.repoDir, ["commit", "-m", "r2 head"]);
    const h2 = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const t2 = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 4;\n");
    git(fx.repoDir, ["add", "."]);
    git(fx.repoDir, ["commit", "-m", "r3 head"]);
    const h3 = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const t3 = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();
    // Push newer unreviewed commit h4 after R3 was evaluated at h3
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 5;\n");
    git(fx.repoDir, ["add", "."]);
    git(fx.repoDir, ["commit", "-m", "unreviewed r4 head"]);
    const h4 = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const t4 = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();

    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, [
      { id: "r1", round_kind: "full", source: "dispatch", head: h1, tree: t1, started_at: new Date(Date.now() - 12 * 60_000).toISOString(), completed_at: new Date(Date.now() - 10 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:1:bug", "app.ts:2:bug", "app.ts:3:bug", "app.ts:4:bug"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: h2, tree: t2, started_at: new Date(Date.now() - 8 * 60_000).toISOString(), completed_at: new Date(Date.now() - 6 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:3:bug", "app.ts:4:bug"], evidence_paths: [] },
      { id: "r3", round_kind: "full", source: "dispatch", head: h3, tree: t3, started_at: new Date(Date.now() - 4 * 60_000).toISOString(), completed_at: new Date(Date.now() - 2 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:4:bug"], evidence_paths: [] },
    ]);

    const stateR3 = mkConvergingInput(h3, t3, 3);
    stateR3.rounds[0]!.evaluated_head_sha = h1;
    stateR3.rounds[0]!.evaluated_tree_sha = t1;
    for (const f of stateR3.rounds[0]!.findings) if (f.evidence) f.evidence.revision_sha = h1;
    stateR3.rounds[1]!.evaluated_head_sha = h2;
    stateR3.rounds[1]!.evaluated_tree_sha = t2;
    for (const f of stateR3.rounds[1]!.findings) if (f.evidence) f.evidence.revision_sha = h2;
    stateR3.current_head_sha = h4;
    stateR3.current_tree_sha = t4;
    // Approval targets ancestor h3, NOT live head h4!
    stateR3.captain_authorization!.target_head_sha = h3;
    writeConvergenceState(envOn, fx.slug, fx.branch, stateR3);

    const loc = locate({ cwd: fx.repoDir, branch: fx.branch, env: envOn });
    if ("code" in loc) throw new Error(loc.message);
    const oldHeadApprove = buildRow(
      {
        ask: "Approve R4 on ancestor H3",
        words: "Approved R4 on H3",
        by: "maintainer-alpha",
        scope: `convergence_r4 ${h3}`,
        pending: "none",
        outcome: "approved",
      },
      fx.branch,
      new Date(Date.now() - 30_000),
    );
    if ("code" in oldHeadApprove) throw new Error(oldHeadApprove.message);
    appendRows(loc, [oldHeadApprove]);

    const gStale = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" });
    expect(gStale!.allowed).toBe(false);
    expect(
      gStale!.convergence?.stop_reasons.includes("r4_authorization_stale_head_sha") ||
        gStale!.convergence?.stop_reasons.includes("missing_r4_captain_authorization"),
    ).toBe(true);

    // Explicitly approving live head h4 unlocks R4
    const liveHeadApprove = buildRow(
      {
        ask: "Approve R4 on live H4",
        words: "Approved R4 on exact live head H4",
        by: "maintainer-alpha",
        scope: `convergence_r4 ${h4}`,
        pending: "none",
        outcome: "approved",
      },
      fx.branch,
      new Date(Date.now() - 10_000),
    );
    if ("code" in liveHeadApprove) throw new Error(liveHeadApprove.message);
    appendRows(loc, [liveHeadApprove]);
    stateR3.captain_authorization!.target_head_sha = h4;
    writeConvergenceState(envOn, fx.slug, fx.branch, stateR3);

    const gLive = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" });
    expect(gLive!.allowed).toBe(true);
    expect(gLive!.convergence?.decision).toBe("allow_captain_r4");
  });

  test("Pilot retry-incomplete honors rollback, prior stop locks, !opts.voicesOnly, and NEVER hijacks an incomplete read_only verification round", () => {
    const fx = makeFixtureRepo("feat/retry-guards");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" };

    // Part A: incomplete R3 round at rounds=2 MUST honor rollback, stop locks, and !voicesOnly
    const r3Out = path.join(fx.stateRoot, "r3-inc");
    fs.mkdirSync(r3Out, { recursive: true });
    fs.writeFileSync(path.join(r3Out, "pass-manifest.json"), JSON.stringify({ pass: "p3", out: r3Out, ledger: path.join(r3Out, "review-ledger.jsonl"), diff_base: "main", readers: [{ reader: "specialist", stage: "specialists", state: "failed" }] }));
    fs.writeFileSync(path.join(r3Out, "review-ledger.jsonl"), JSON.stringify({ event: "rendered", reader: "specialist" }) + "\n");

    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, [
      ...makeTwoCompletedRounds("2222222222222222222222222222222222222222", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
      {
        id: "r3-inc",
        round_kind: "full",
        source: "dispatch",
        head: fx.head,
        tree: fx.tree,
        wtree: fx.tree,
        out: r3Out,
        ledger: path.join(r3Out, "review-ledger.jsonl"),
        started_at: new Date(Date.now() - 60_000).toISOString(),
        status: "in_progress",
        blocking_open: [],
        evidence_paths: [],
      },
    ]);

    // Rollback active MUST block retry-incomplete
    const gRollback = evaluateDispatchGate(fx.repoDir, { ...envOn, [CONVERGENCE_ROLLBACK_ENV]: "1" }, { kind: "pass", nextStep: "full", pass: 2, last: "full", base: "main" });
    expect(gRollback!.allowed).toBe(false);
    expect(gRollback!.mode).toBe("blocked");

    // voicesOnly MUST NOT enter retry-incomplete
    const gVoicesOnly = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "voices", voicesOnly: true, pass: 2, last: "full", base: "main" });
    expect(gVoicesOnly!.mode).not.toBe("retry-incomplete");

    // prBody with mark:"stop" MUST block retry-incomplete
    const stopBody = ["```gstack-receipt-runs", JSON.stringify({ run: "old-stop", mark: "stop", head: fx.head, tree: fx.tree, passes: 2 }), "```"].join("\n");
    const gBodyStop = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 2, last: "full", base: "main", prBody: stopBody });
    expect(gBodyStop!.allowed).toBe(false);
    expect(gBodyStop!.mode).toBe("blocked");

    // external_prior_stop_locked MUST block retry-incomplete
    recordExternalPrHistory(fx.repoDir, envOn, { hasStopMark: true });
    const gExtStop = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 2, last: "full", base: "main" });
    expect(gExtStop!.allowed).toBe(false);
    expect(gExtStop!.mode).toBe("blocked");

    // Part B: incomplete read_only verification round at rounds>=2 MUST NEVER be hijacked by retry-incomplete
    const fxRo = makeFixtureRepo("feat/retry-readonly");
    const envRo = { ...fxRo.env, [CONVERGENCE_TOGGLE_ENV]: "1" };
    const roOut = path.join(fxRo.stateRoot, "ro-inc");
    fs.mkdirSync(roOut, { recursive: true });
    fs.writeFileSync(path.join(roOut, "pass-manifest.json"), JSON.stringify({ pass: "p-ro", out: roOut, ledger: path.join(roOut, "review-ledger.jsonl"), diff_base: "main", read_only: true, readers: [{ reader: "specialist", stage: "specialists", state: "failed" }] }));
    fs.writeFileSync(path.join(roOut, "review-ledger.jsonl"), JSON.stringify({ event: "rendered", reader: "specialist" }) + "\n");
    writeLedgerRounds(fxRo.repoDir, envRo, fxRo.branch, fxRo.slug, [
      ...makeTwoCompletedRounds("2222222222222222222222222222222222222222", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
      {
        id: "ro-inc",
        round_kind: "full",
        source: "dispatch",
        read_only: true,
        head: fxRo.head,
        tree: fxRo.tree,
        wtree: fxRo.tree,
        out: roOut,
        ledger: path.join(roOut, "review-ledger.jsonl"),
        started_at: new Date(Date.now() - 60_000).toISOString(),
        status: "in_progress",
        blocking_open: [],
        evidence_paths: [],
      },
    ]);
    const gRoRetry = evaluateDispatchGate(fxRo.repoDir, envRo, { kind: "pass", nextStep: "full", base: "main" });
    expect(gRoRetry!.mode).not.toBe("retry-incomplete");
  });

  test("checkManifestGate admittedPilotRound enforces !meta.read_only, !r.read_only, !r.completed_at, status==='in_progress', rollback, and stop lock", () => {
    const fx = makeFixtureRepo("feat/resume-guards");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" };
    const mainSha = git(fx.repoDir, ["rev-parse", "main"]);
    const loc = branchRoundsPath(fx.repoDir, envOn, fx.branch);

    // Seed real UUID unconsumed start file under .review-starts/ + rendered ledger
    const startsDir = path.join(fx.stateRoot, "projects", fx.slug, ".review-starts");
    fs.mkdirSync(startsDir, { recursive: true });
    const mfDirRo = path.join(fx.stateRoot, "ro-manifest");
    fs.mkdirSync(mfDirRo, { recursive: true });
    fs.writeFileSync(path.join(mfDirRo, "pass-manifest.json"), JSON.stringify({ pass: "p-ro", out: mfDirRo, ledger: path.join(mfDirRo, "review-ledger.jsonl"), diff_base: mainSha, read_only: true, readers: [{ reader: "specialist", stage: "specialists", state: "pending" }] }));
    const mfPathRo = path.join(mfDirRo, "stage-manifest.json");
    const startToken = "11111111-1111-4111-8111-111111111111";
    fs.writeFileSync(
      path.join(startsDir, `${startToken}.json`),
      JSON.stringify({ token: startToken, skill: "review", branch: fx.branch, repo: fx.repoDir, wtree: fx.tree, started_at: new Date().toISOString() }),
    );
    fs.writeFileSync(path.join(mfDirRo, "review-ledger.jsonl"), JSON.stringify({ event: "rendered", reader: "specialist" }) + "\n");
    fs.writeFileSync(
      mfPathRo,
      JSON.stringify({
        pass: "p-ro",
        out: mfDirRo,
        ledger: path.join(mfDirRo, "review-ledger.jsonl"),
        diff_base: mainSha,
        read_only: true,
        bound_head: fx.head,
        bound_tree: fx.tree,
        log_starts: { review: startToken },
        readers: [{ reader: "specialist", stage: "specialists", state: "failed" }],
      }),
    );

    // 1. Read-only manifest + read_only round + dirty working tree + unconsumed start MUST NOT bypass read_only guards via admittedPilotRound
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, [
      ...makeTwoCompletedRounds("2222222222222222222222222222222222222222", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
      {
        id: "ro-1",
        round_kind: "full",
        source: "dispatch",
        read_only: true,
        head: fx.head,
        tree: fx.tree,
        out: mfDirRo,
        ledger: path.join(mfDirRo, "review-ledger.jsonl"),
        started_at: new Date(Date.now() - 60_000).toISOString(),
        status: "in_progress",
        blocking_open: [],
        evidence_paths: [],
      },
    ]);
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const mutated = true;\n");
    const gRoBypass = evaluateDispatchGate(fx.repoDir, envOn, { kind: "stage", manifestPath: mfPathRo, stage: "voices", base: "main" });
    expect(gRoBypass!.allowed).toBe(false);
    git(fx.repoDir, ["checkout", "--", "app.ts"]);

    // 2. Finalized non-read-only R3 round with unconsumed start MUST NOT resume via admittedPilotRound
    const mfDirFin = path.join(fx.stateRoot, "r3-finalized");
    fs.mkdirSync(mfDirFin, { recursive: true });
    fs.writeFileSync(path.join(mfDirFin, "review-ledger.jsonl"), JSON.stringify({ event: "rendered", reader: "specialist" }) + "\n");
    fs.writeFileSync(path.join(mfDirFin, "pass-manifest.json"), JSON.stringify({ pass: "p3", out: mfDirFin, ledger: path.join(mfDirFin, "review-ledger.jsonl"), diff_base: mainSha, readers: [{ reader: "specialist", stage: "specialists", state: "pending" }] }));
    const mfPathFin = path.join(mfDirFin, "stage-manifest.json");
    fs.writeFileSync(
      mfPathFin,
      JSON.stringify({
        pass: "p3",
        out: mfDirFin,
        ledger: path.join(mfDirFin, "review-ledger.jsonl"),
        diff_base: mainSha,
        bound_head: fx.head,
        bound_tree: fx.tree,
        log_starts: { review: startToken },
        readers: [{ reader: "specialist", stage: "specialists", state: "collected" }],
      }),
    );
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, [
      ...makeTwoCompletedRounds("2222222222222222222222222222222222222222", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
      {
        id: "r3-fin",
        round_kind: "full",
        source: "dispatch",
        head: fx.head,
        tree: fx.tree,
        wtree: fx.tree,
        out: mfDirFin,
        started_at: new Date(Date.now() - 120_000).toISOString(),
        completed_at: new Date(Date.now() - 60_000).toISOString(),
        status: "issues_found",
        blocking_open: ["app.ts:1:bug"],
        evidence_paths: [],
      },
    ]);
    const gFin = evaluateDispatchGate(fx.repoDir, envOn, { kind: "stage", manifestPath: mfPathFin, stage: "red-team", base: "main" });
    expect(gFin!.allowed).toBe(false);

    // 3. Active in-progress non-read-only R3 round resumes when unlocked, and blocks on rollback or prior stop lock
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, [
      ...makeTwoCompletedRounds("2222222222222222222222222222222222222222", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
      {
        id: "r3-live",
        round_kind: "full",
        source: "dispatch",
        head: fx.head,
        tree: fx.tree,
        wtree: fx.tree,
        out: mfDirFin,
        ledger: path.join(mfDirFin, "review-ledger.jsonl"),
        started_at: new Date(Date.now() - 60_000).toISOString(),
        status: "in_progress",
        blocking_open: [],
        evidence_paths: [],
      },
    ]);
    const gResumeOk = evaluateDispatchGate(fx.repoDir, envOn, { kind: "stage", manifestPath: mfPathFin, stage: "red-team", base: "main" });
    expect(gResumeOk!.allowed).toBe(true);
    expect(gResumeOk!.mode).toBe("resume");

    const gResumeRollback = evaluateDispatchGate(fx.repoDir, { ...envOn, [CONVERGENCE_ROLLBACK_ENV]: "1" }, { kind: "stage", manifestPath: mfPathFin, stage: "red-team", base: "main" });
    expect(gResumeRollback!.allowed).toBe(false);

    recordExternalPrHistory(fx.repoDir, envOn, { hasStopMark: true });
    const gResumeLocked = evaluateDispatchGate(fx.repoDir, envOn, { kind: "stage", manifestPath: mfPathFin, stage: "red-team", base: "main" });
    expect(gResumeLocked!.allowed).toBe(false);

    // 4. Even with 0 unconsumed starts, mid-pass stage advancement on a convergence_pilot round halts immediately on ROLLBACK=1 or PILOT=0
    fs.rmSync(startsDir, { recursive: true, force: true });
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, [
      ...makeTwoCompletedRounds("2222222222222222222222222222222222222222", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
      {
        id: "r3-pilot-stage",
        round_kind: "full",
        source: "dispatch",
        convergence_pilot: true,
        head: fx.head,
        tree: fx.tree,
        wtree: fx.tree,
        out: mfDirFin,
        ledger: path.join(mfDirFin, "review-ledger.jsonl"),
        started_at: new Date(Date.now() - 60_000).toISOString(),
        status: "in_progress",
        blocking_open: [],
        evidence_paths: [],
      },
    ]);
    expect(evaluateDispatchGate(fx.repoDir, envOn, { kind: "stage", manifestPath: mfPathFin, stage: "red-team", base: "main" })!.allowed).toBe(true);
    expect(evaluateDispatchGate(fx.repoDir, { ...envOn, [CONVERGENCE_ROLLBACK_ENV]: "1" }, { kind: "stage", manifestPath: mfPathFin, stage: "red-team", base: "main" })!.allowed).toBe(false);
    expect(evaluateDispatchGate(fx.repoDir, { ...envOn, [CONVERGENCE_TOGGLE_ENV]: "0" }, { kind: "stage", manifestPath: mfPathFin, stage: "red-team", base: "main" })!.allowed).toBe(false);
  });

  test("R171 stop-lock soundness: completed read_only pass at cap NEVER supersedes a zero-blocker cap-refusal to unlock Pilot R3/R4", () => {
    const fx = makeFixtureRepo("feat/readonly-stop-lock");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" };
    const h1 = fx.head;
    const t1 = fx.tree;
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 3;\n");
    git(fx.repoDir, ["add", "."]);
    git(fx.repoDir, ["commit", "-m", "r2 clean"]);
    const h2 = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const t2 = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 4;\n");
    git(fx.repoDir, ["add", "."]);
    git(fx.repoDir, ["commit", "-m", "post-clean h3"]);
    const h3 = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const t3 = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();

    const stopAt = new Date(Date.now() - 120_000).toISOString();
    const roStart = new Date(Date.now() - 90_000).toISOString();
    const roDone = new Date(Date.now() - 60_000).toISOString();
    writeLedgerRounds(
      fx.repoDir,
      envOn,
      fx.branch,
      fx.slug,
      [
        { id: "r1", round_kind: "full", source: "dispatch", head: h1, tree: t1, started_at: new Date(Date.now() - 300_000).toISOString(), completed_at: new Date(Date.now() - 240_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:1:bug"], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: h2, tree: t2, started_at: new Date(Date.now() - 200_000).toISOString(), completed_at: new Date(Date.now() - 150_000).toISOString(), status: "clean", blocking_open: [], evidence_paths: [] },
        { id: "ro-after-cap", round_kind: "full", source: "dispatch", read_only: true, head: h3, tree: t3, started_at: roStart, completed_at: roDone, status: "issues_found", blocking_open: ["app.ts:4:bug"], evidence_paths: [] },
      ],
      [
        {
          at: stopAt,
          run: "ship-cap",
          head: h3,
          tree: t3,
          rounds: 2,
          cap: 2,
          reason: "PR_ROUND_CAP",
          unresolved_blockers: [],
          evidence_paths: [],
          source: "cap-refusal",
        },
      ],
    );

    const validR3 = mkConvergingInput(h2, t2, 2);
    validR3.rounds[0]!.evaluated_head_sha = h1;
    validR3.rounds[0]!.evaluated_tree_sha = t1;
    for (const f of validR3.rounds[0]!.findings) if (f.evidence) f.evidence.revision_sha = h1;
    validR3.current_head_sha = h3;
    validR3.current_tree_sha = t3;

    const gate = evaluateDispatchGate(fx.repoDir, envOn, {
      kind: "plan",
      nextStep: "stop",
      pass: 2,
      last: "full",
      base: "main",
      convergenceInput: validR3,
    });
    expect(gate!.allowed).toBe(false);
    expect(gate!.lines.some((l) => l.includes("prior_r171_stop_locked"))).toBe(true);
  });

  test("reconcileExternalPrHistoryFromBody persists stop lock even when ledger file does not exist yet", () => {
    const fx = makeFixtureRepo("feat/reconcile-missing-ledger");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" };
    const loc = branchRoundsPath(fx.repoDir, envOn, fx.branch);
    expect(fs.existsSync(loc.file)).toBe(false);

    const stopBody = [
      "```gstack-receipt-runs",
      JSON.stringify({ run: "remote-stop", mark: "stop", head: fx.head, tree: fx.tree, passes: 2, at: "2026-12-10T00:00:00Z" }),
      "```",
    ].join("\n");
    const res = reconcileExternalPrHistoryFromBody(fx.repoDir, envOn, stopBody);
    expect(res.ok).toBe(true);
    expect(fs.existsSync(loc.file)).toBe(true);
    expect(readBranchRoundLedger(loc.file, fx.branch, fx.slug).external_prior_stop_locked).toBe(true);
  });

  test("Shadow parity + hardening: shared verifyHeadAlignment/R4 checks, independent cost env parsing, required objective_started_at_utc + round timestamps, no unrelated projects/* scan, stopped round rejection & SHA casing", () => {
    // 1. Shadow evaluation matches live pilot on post-fix ancestor commit AND unverified vs verified R4 auth
    const fx = makeFixtureRepo("feat/shadow-parity");
    const envOff = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "0", GSTACK_CAPY: undefined, GSTACK_APPROVALS_MIRROR: "0" };
    const h1 = fx.head;
    const t1 = fx.tree;
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 3;\n");
    git(fx.repoDir, ["add", "."]);
    git(fx.repoDir, ["commit", "-m", "r2"]);
    const h2 = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const t2 = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 4;\n");
    git(fx.repoDir, ["add", "."]);
    git(fx.repoDir, ["commit", "-m", "post-fix h3"]);
    const h3 = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const t3 = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();

    writeLedgerRounds(fx.repoDir, envOff, fx.branch, fx.slug, [
      { id: "r1", round_kind: "full", source: "dispatch", head: h1, tree: t1, started_at: new Date(Date.now() - 8 * 60_000).toISOString(), completed_at: new Date(Date.now() - 6 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:1:bug"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: h2, tree: t2, started_at: new Date(Date.now() - 4 * 60_000).toISOString(), completed_at: new Date(Date.now() - 2 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:2:bug"], evidence_paths: [] },
    ]);
    const postFix = mkConvergingInput(h2, t2, 2);
    postFix.rounds[0]!.evaluated_head_sha = h1;
    postFix.rounds[0]!.evaluated_tree_sha = t1;
    for (const f of postFix.rounds[0]!.findings) if (f.evidence) f.evidence.revision_sha = h1;
    postFix.current_head_sha = h3;
    postFix.current_tree_sha = t3;
    writeConvergenceState(envOff, fx.slug, fx.branch, postFix);

    const sPost = readBranchRoundSummary(fx.repoDir, envOff)!;
    const lPost = readBranchRoundLedger(sPost.file, sPost.branch, sPost.slug);
    const shPost = recordShadowConvergenceTelemetry(fx.repoDir, envOff, {
      summary: sPost,
      ledger: lPost,
      eventKind: "plan",
      nextStep: "stop",
      standingAllowed: false,
      standingMode: "blocked",
    });
    expect(shPost!.shadow_evaluation.would_decision).toBe("allow_autonomous_r3");
    expect(shPost!.shadow_evaluation.would_allow_continue).toBe(true);

    // Shadow R3 with forged JSON captain_authorization (no gstack-approvals row) MUST NOT claim would_allow_continue=true
    writeLedgerRounds(fx.repoDir, envOff, fx.branch, fx.slug, [
      { id: "r1", round_kind: "full", source: "dispatch", head: h1, tree: t1, started_at: new Date(Date.now() - 12 * 60_000).toISOString(), completed_at: new Date(Date.now() - 10 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:1:bug", "app.ts:2:bug", "app.ts:3:bug", "app.ts:4:bug"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: h2, tree: t2, started_at: new Date(Date.now() - 8 * 60_000).toISOString(), completed_at: new Date(Date.now() - 6 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:3:bug", "app.ts:4:bug"], evidence_paths: [] },
      { id: "r3", round_kind: "full", source: "dispatch", head: h3, tree: t3, started_at: new Date(Date.now() - 4 * 60_000).toISOString(), completed_at: new Date(Date.now() - 2 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:4:bug"], evidence_paths: [] },
    ]);
    const r3Forged = mkConvergingInput(h3, t3, 3);
    r3Forged.rounds[0]!.evaluated_head_sha = h1;
    r3Forged.rounds[0]!.evaluated_tree_sha = t1;
    for (const f of r3Forged.rounds[0]!.findings) if (f.evidence) f.evidence.revision_sha = h1;
    r3Forged.rounds[1]!.evaluated_head_sha = h2;
    r3Forged.rounds[1]!.evaluated_tree_sha = t2;
    for (const f of r3Forged.rounds[1]!.findings) if (f.evidence) f.evidence.revision_sha = h2;
    writeConvergenceState(envOff, fx.slug, fx.branch, r3Forged);
    const sR3 = readBranchRoundSummary(fx.repoDir, envOff)!;
    const lR3 = readBranchRoundLedger(sR3.file, sR3.branch, sR3.slug);
    const shForged = recordShadowConvergenceTelemetry(fx.repoDir, envOff, {
      summary: sR3,
      ledger: lR3,
      eventKind: "plan",
      nextStep: "stop",
      standingAllowed: false,
      standingMode: "blocked",
    });
    expect(shForged!.shadow_evaluation.would_allow_continue).toBe(false);
    expect(shForged!.shadow_evaluation.would_stop_reasons).toContain("missing_r4_captain_authorization");

    // 2. clampLiveCosts parses GSTACK_OBJECTIVE_LIST_COST_USD and GSTACK_OBJECTIVE_COST_USD independently
    const fxCost = makeFixtureRepo("feat/cost-env");
    const envCost = {
      ...fxCost.env,
      [CONVERGENCE_TOGGLE_ENV]: "1",
      GSTACK_OBJECTIVE_LIST_COST_USD: "",
      GSTACK_OBJECTIVE_COST_USD: "200",
    };
    writeLedgerRounds(fxCost.repoDir, envCost, fxCost.branch, fxCost.slug, makeTwoCompletedRounds(fxCost.head, fxCost.tree));
    const sCost = readBranchRoundSummary(fxCost.repoDir, envCost)!;
    const lCost = readBranchRoundLedger(sCost.file, sCost.branch, sCost.slug);
    const costRes = evaluateBranchConvergencePilot(fxCost.repoDir, envCost, sCost, lCost, {
      convergenceInput: mkConvergingInput(fxCost.head, fxCost.tree, 2),
    });
    expect(costRes.allowContinue).toBe(false);
    expect(costRes.decision?.decision).toBe("stop_objective_cost_ceiling");

    // 3. isStructurallyValidInput requires non-empty valid ISO objective_started_at_utc, and estimateCurrentPrWallSeconds includes raw.rounds[].evaluated_at_utc
    const missingStart = mkConvergingInput(fxCost.head, fxCost.tree, 2);
    delete (missingStart.lineage as unknown as Record<string, unknown>).objective_started_at_utc;
    expect(isStructurallyValidInput(missingStart)).toBe(false);
    const badStart = mkConvergingInput(fxCost.head, fxCost.tree, 2);
    badStart.lineage.objective_started_at_utc = "not-a-timestamp";
    expect(isStructurallyValidInput(badStart)).toBe(false);

    const nowMs = Date.now();
    const oldRoundState = mkConvergingInput(fxCost.head, fxCost.tree, 2);
    oldRoundState.lineage.current_pr_elapsed_wall_seconds = 60;
    oldRoundState.lineage.objective_started_at_utc = new Date(nowMs - 60_000).toISOString();
    oldRoundState.rounds[0]!.evaluated_at_utc = new Date(nowMs - 25 * 3600 * 1000).toISOString();
    const estWall = estimateCurrentPrWallSeconds(sCost, lCost, oldRoundState, nowMs);
    expect(estWall).toBeGreaterThanOrEqual(25 * 3600 - 5);

    // 4. Unrelated projects/<other>/approvals/<branch>.jsonl MUST NOT cause locate() to create projects/<this-slug>
    const fxIso = makeFixtureRepo("feat/no-proj-scan");
    const isoState = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-iso-proj-"));
    tempDirs.push(isoState);
    const otherApprovals = path.join(isoState, "projects", "unrelated-other-repo", "approvals", `${branchKey(fxIso.branch)}.jsonl`);
    fs.mkdirSync(path.dirname(otherApprovals), { recursive: true });
    fs.writeFileSync(otherApprovals, "{}\n");
    const envIso = { ...fxIso.env, GSTACK_STATE_ROOT: isoState, GSTACK_PROJECT_SLUG: undefined, GSTACK_CAPY: undefined, GSTACK_APPROVALS_MIRROR: "0", [CONVERGENCE_TOGGLE_ENV]: "1" };
    // Evaluate R3 check read-only with synthetic 3-round summary (no local ledger files under isoState)
    const baseSummary = readBranchRoundSummary(fxIso.repoDir, envIso)!;
    const synthSummary = { ...baseSummary, rounds: 3, full: 3, records: [
      { id: "r1", round_kind: "full" as const, source: "dispatch" as const, head: "1111111111111111111111111111111111111111", tree: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", started_at: new Date(nowMs - 90_000).toISOString(), completed_at: new Date(nowMs - 80_000).toISOString(), status: "issues_found" as const, blocking_open: ["a"], evidence_paths: [] },
      { id: "r2", round_kind: "full" as const, source: "dispatch" as const, head: fxIso.head, tree: fxIso.tree, started_at: new Date(nowMs - 60_000).toISOString(), completed_at: new Date(nowMs - 50_000).toISOString(), status: "issues_found" as const, blocking_open: ["a"], evidence_paths: [] },
      { id: "r3", round_kind: "full" as const, source: "dispatch" as const, head: fxIso.head, tree: fxIso.tree, started_at: new Date(nowMs - 30_000).toISOString(), completed_at: new Date(nowMs - 20_000).toISOString(), status: "issues_found" as const, blocking_open: ["a"], evidence_paths: [] },
    ] };
    evaluateBranchConvergencePilot(fxIso.repoDir, envIso, synthSummary, { branch: fxIso.branch, slug: baseSummary.slug, rounds: synthSummary.records, stops: [] }, {
      convergenceInput: mkConvergingInput(fxIso.head, fxIso.tree, 3),
    });
    expect(fs.existsSync(path.join(isoState, "projects", baseSummary.slug))).toBe(false);

    // 5. Reject non-verified r.status==='stopped' rounds AND normalize uppercase SHA casing in verifyHeadAlignment
    const stoppedRounds = makeTwoCompletedRounds(fxCost.head, fxCost.tree);
    stoppedRounds[1]!.status = "stopped";
    writeLedgerRounds(fxCost.repoDir, { ...fxCost.env, [CONVERGENCE_TOGGLE_ENV]: "1" }, fxCost.branch, fxCost.slug, stoppedRounds);
    const sStopped = readBranchRoundSummary(fxCost.repoDir, { ...fxCost.env, [CONVERGENCE_TOGGLE_ENV]: "1" })!;
    const lStopped = readBranchRoundLedger(sStopped.file, sStopped.branch, sStopped.slug);
    const stoppedRes = evaluateBranchConvergencePilot(fxCost.repoDir, { ...fxCost.env, [CONVERGENCE_TOGGLE_ENV]: "1" }, sStopped, lStopped, {
      convergenceInput: mkConvergingInput(fxCost.head, fxCost.tree, 2),
    });
    expect(stoppedRes.allowContinue).toBe(false);
    expect(stoppedRes.reason).toContain("non_verified_stopped_round");

    // Uppercase SHAs in convergence state normalize cleanly to match git lowercase SHAs
    writeLedgerRounds(fxCost.repoDir, { ...fxCost.env, [CONVERGENCE_TOGGLE_ENV]: "1" }, fxCost.branch, fxCost.slug, makeTwoCompletedRounds(fxCost.head, fxCost.tree));
    const sUpper = readBranchRoundSummary(fxCost.repoDir, { ...fxCost.env, [CONVERGENCE_TOGGLE_ENV]: "1" })!;
    const lUpper = readBranchRoundLedger(sUpper.file, sUpper.branch, sUpper.slug);
    const upperState = mkConvergingInput(fxCost.head.toUpperCase(), fxCost.tree.toUpperCase(), 2);
    const upperRes = evaluateBranchConvergencePilot(fxCost.repoDir, { ...fxCost.env, [CONVERGENCE_TOGGLE_ENV]: "1" }, sUpper, lUpper, {
      convergenceInput: upperState,
    });
    expect(upperRes.allowContinue).toBe(true);
    expect(upperRes.decision?.decision).toBe("allow_autonomous_r3");
  });
});

describe.skipIf(process.platform === "win32")("CLI & cross-host redesign regressions (single-authority voices routing, pilot retry upgrade, fail-closed hosted gh)", () => {
  test("Single-authority gate-class routing preserves recoverable_pilot_refusal, handles completed Step 11 voices at HEAD, and upgrades plan for pilot retry-incomplete", () => {
    const fx = makeFixtureRepo("feat/gate-single-auth");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" };
    fs.mkdirSync(path.join(fx.repoDir, "lib"), { recursive: true });
    fs.writeFileSync(path.join(fx.repoDir, "lib", "ship-policy.ts"), "export const p = 1;\n");
    git(fx.repoDir, ["add", "."]);
    git(fx.repoDir, ["commit", "-m", "gate r2"]);
    const h2 = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const t2 = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();

    // 1. Gate-class at H2 with BOTH Step 9 and Step 11 voices already completed at H2 (without --adversarial-ran) -> upgrades to full R3
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, [
      { id: "gr1", round_kind: "full", source: "dispatch", head: fx.head, tree: fx.tree, started_at: new Date(Date.now() - 8 * 60_000).toISOString(), completed_at: new Date(Date.now() - 6 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:1:bug", "app.ts:3:bug"], evidence_paths: [] },
      { id: "gr2", round_kind: "full", source: "dispatch", head: h2, tree: t2, started_at: new Date(Date.now() - 4 * 60_000).toISOString(), completed_at: new Date(Date.now() - 2 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:3:bug"], evidence_paths: [] },
    ]);
    const gateLoc = branchRoundsPath(fx.repoDir, envOn, fx.branch);
    fs.mkdirSync(path.dirname(gateLoc.reviewLog), { recursive: true });
    fs.writeFileSync(
      gateLoc.reviewLog,
      JSON.stringify({ skill: "codex-review", via: "ship", commit_full: h2, timestamp: new Date(Date.now() - 30_000).toISOString(), status: "issues_found" }) + "\n",
    );
    const convH2 = mkConvergingInput(h2, t2, 2);
    convH2.rounds[0]!.evaluated_head_sha = fx.head;
    convH2.rounds[0]!.evaluated_tree_sha = fx.tree;
    for (const f of convH2.rounds[0]!.findings) if (f.evidence) f.evidence.revision_sha = fx.head;
    writeConvergenceState(envOn, fx.slug, fx.branch, convH2);

    const h2VoicesDone = spawnSync(
      REVIEW_PLAN_BIN,
      ["--base", "main", "--pass", "2", "--last", "full", "--blocking-open", "--declare-risk", "policy", "--json"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000, env: envOn },
    );
    expect(h2VoicesDone.status).toBe(0);
    const h2DoneJson = JSON.parse(h2VoicesDone.stdout ?? "{}") as { next: { step: string }; dispatches: unknown[]; branch_round_cap: { mode: string; blocked: boolean } };
    expect(h2DoneJson.next.step).toBe("full");
    expect(h2DoneJson.dispatches.length).toBeGreaterThan(0);
    expect(h2DoneJson.branch_round_cap.mode).toBe("convergence-pilot");
    expect(h2DoneJson.branch_round_cap.blocked).toBe(false);

    // 2. Post-fix H3 with recoverable refusal (dirty working tree) MUST preserve recoverable_pilot_refusal=true!
    fs.writeFileSync(path.join(fx.repoDir, "lib", "ship-policy.ts"), "export const p = 2;\n");
    git(fx.repoDir, ["add", "."]);
    git(fx.repoDir, ["commit", "-m", "gate r3 fix"]);
    const h3 = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const t3 = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();
    fs.writeFileSync(path.join(fx.repoDir, "lib", "ship-policy.ts"), "export const p = 999; // dirty\n");

    const dirtyPlan = spawnSync(
      REVIEW_PLAN_BIN,
      ["--base", "main", "--pass", "2", "--last", "full", "--fixed-blocking", "--declare-risk", "policy", "--json"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000, env: envOn },
    );
    expect(dirtyPlan.status).toBe(0);
    const dirtyJson = JSON.parse(dirtyPlan.stdout ?? "{}") as { next: { step: string }; branch_round_cap: { blocked: boolean; recoverable_pilot_refusal?: boolean; lines: string[] } };
    expect(dirtyJson.next.step).toBe("stop");
    expect(dirtyJson.branch_round_cap.blocked).toBe(true);
    expect(dirtyJson.branch_round_cap.recoverable_pilot_refusal).toBe(true);
    expect(dirtyJson.branch_round_cap.lines.some((l) => l.includes("dirty_working_tree"))).toBe(true);
    git(fx.repoDir, ["checkout", "--", "lib/ship-policy.ts"]);

    // 3. Pilot retry-incomplete at rounds>=2 MUST upgrade plan from stop/voices to full with dispatches
    const r3RetryOut = path.join(fx.stateRoot, "r3-cli-retry");
    fs.mkdirSync(r3RetryOut, { recursive: true });
    fs.writeFileSync(path.join(r3RetryOut, "pass-manifest.json"), JSON.stringify({ pass: "p3", out: r3RetryOut, ledger: path.join(r3RetryOut, "review-ledger.jsonl"), diff_base: "main", readers: [{ reader: "specialist", stage: "specialists", state: "failed" }] }));
    fs.writeFileSync(path.join(r3RetryOut, "review-ledger.jsonl"), JSON.stringify({ event: "rendered", reader: "specialist" }) + "\n");
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, [
      { id: "gr1", round_kind: "full", source: "dispatch", head: fx.head, tree: fx.tree, started_at: new Date(Date.now() - 8 * 60_000).toISOString(), completed_at: new Date(Date.now() - 6 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:1:bug", "app.ts:3:bug"], evidence_paths: [] },
      { id: "gr2", round_kind: "full", source: "dispatch", head: h2, tree: t2, started_at: new Date(Date.now() - 4 * 60_000).toISOString(), completed_at: new Date(Date.now() - 2 * 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:3:bug"], evidence_paths: [] },
      { id: "gr3-inc", round_kind: "full", source: "dispatch", head: h3, tree: t3, wtree: t3, out: r3RetryOut, ledger: path.join(r3RetryOut, "review-ledger.jsonl"), started_at: new Date(Date.now() - 30_000).toISOString(), status: "in_progress", blocking_open: [], evidence_paths: [] },
    ]);

    const retryPlan = spawnSync(
      REVIEW_PLAN_BIN,
      ["--base", "main", "--pass", "2", "--last", "full", "--fixed-blocking", "--declare-risk", "policy", "--json"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000, env: envOn },
    );
    expect(retryPlan.status).toBe(0);
    const retryJson = JSON.parse(retryPlan.stdout ?? "{}") as { next: { step: string }; dispatches: unknown[]; branch_round_cap: { blocked: boolean; mode: string } };
    expect(retryJson.next.step).toBe("full");
    expect(retryJson.dispatches.length).toBeGreaterThan(0);
    expect(retryJson.branch_round_cap.blocked).toBe(false);
    expect(retryJson.branch_round_cap.mode).toBe("retry-incomplete");
  }, 45_000);

  test("Cross-host stop-lock fail-closed: hosted gh errors fail closed in hydrateExternalPrHistory, recordExternalPrHistory, and standalone gstack-review-plan; hosted PR stop mark locks standalone plan and recordExternalPrHistory", () => {
    const fx = makeFixtureRepo("feat/cross-host-gh");
    git(fx.repoDir, ["remote", "add", "origin", "https://github.com/demo/repo.git"]);
    writeLedgerRounds(fx.repoDir, fx.env, fx.branch, fx.slug, makeTwoCompletedRounds(fx.head, fx.tree));
    writeConvergenceState(fx.env, fx.slug, fx.branch, mkConvergingInput(fx.head, fx.tree, 2));

    // 1. Failing gh (exit 1): MUST fail closed across hydrateExternalPrHistory, recordExternalPrHistory, and standalone gstack-review-plan under Pilot=1
    const failGhDir = makeFakeGhBin("echo 'network down' >&2; exit 1");
    const envFailGh = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1", PATH: `${failGhDir}:${process.env.PATH ?? ""}` };

    const hydFail = hydrateExternalPrHistory(fx.repoDir, "main", envFailGh);
    expect(hydFail.persistError).toBeTruthy();

    // recordExternalPrHistory stays best-effort on hosted lookup so gstack-ship-receipt stop can still persist local stops offline
    const recFail = recordExternalPrHistory(fx.repoDir, envFailGh, { priorRounds: 2, priorFull: 2 });
    expect(recFail.ok).toBe(true);

    const planFail = spawnSync(
      REVIEW_PLAN_BIN,
      ["--base", "main", "--pass", "2", "--last", "full", "--blocking-open", "--json"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000, env: envFailGh },
    );
    expect(planFail.status).toBe(0);
    const planFailJson = JSON.parse(planFail.stdout ?? "{}") as { next: { step: string }; branch_round_cap: { blocked: boolean; recoverable_pilot_refusal?: boolean; lines: string[] } };
    expect(planFailJson.next.step).toBe("stop");
    expect(planFailJson.branch_round_cap.blocked).toBe(true);
    expect(planFailJson.branch_round_cap.recoverable_pilot_refusal).toBe(true);
    expect(planFailJson.branch_round_cap.lines.some((l) => l.includes("hosted_pr_stop_check_failed"))).toBe(true);

    // 2. Clean gh returning NO open PR (exit 0, empty stdout): MUST NOT fail closed
    const noPrGhDir = makeFakeGhBin("exit 0");
    const envNoPr = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1", PATH: `${noPrGhDir}:${process.env.PATH ?? ""}` };
    const hydNoPr = hydrateExternalPrHistory(fx.repoDir, "main", envNoPr);
    expect(hydNoPr.persistError).toBeUndefined();

    // 3. Hosted gh returning an open PR body with mark:"stop": locks standalone gstack-review-plan AND persists external_prior_stop_locked via recordExternalPrHistory (ship-preflight path)
    const stopBody = JSON.stringify({
      body: [
        "Summary.",
        "```gstack-receipt-runs",
        JSON.stringify({ run: "remote-stop", mark: "stop", head: fx.head, tree: fx.tree, passes: 2 }),
        "```",
      ].join("\n"),
    });
    const stopBodyFile = path.join(fx.stateRoot, "gh-stop-body.json");
    fs.writeFileSync(stopBodyFile, stopBody);
    const stopGhDir = makeFakeGhBin(`if [ "$1" = "pr" ] && [ "$2" = "list" ]; then echo "99"; exit 0; fi; cat "${stopBodyFile}"`);
    const envStopGh = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1", PATH: `${stopGhDir}:${process.env.PATH ?? ""}` };

    const planStop = spawnSync(
      REVIEW_PLAN_BIN,
      ["--base", "main", "--pass", "2", "--last", "full", "--blocking-open", "--json"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000, env: envStopGh },
    );
    expect(planStop.status).toBe(0);
    const planStopJson = JSON.parse(planStop.stdout ?? "{}") as { next: { step: string }; branch_round_cap: { blocked: boolean; lines: string[] } };
    expect(planStopJson.next.step).toBe("stop");
    expect(planStopJson.branch_round_cap.blocked).toBe(true);
    expect(planStopJson.branch_round_cap.lines.some((l) => l.includes("prior_r171_stop_locked"))).toBe(true);

    // ship-preflight path: recordExternalPrHistory without explicit hasStopMark MUST persist external_prior_stop_locked
    const recStop = recordExternalPrHistory(fx.repoDir, envStopGh, { priorRounds: 2, priorFull: 2 });
    expect(recStop.ok).toBe(true);
    const loc = branchRoundsPath(fx.repoDir, envStopGh, fx.branch);
    expect(readBranchRoundLedger(loc.file, fx.branch, fx.slug).external_prior_stop_locked).toBe(true);
  }, 45_000);
});

describe("Pass 1 review & Capy R1 regressions (unified pilot guard, hosted history, plan dispatch, authoritative cross-check, R4 clock, shadow cost)", () => {
  test("State matrix: convergence_r4 x pending, standing, words_by, and conditional pending!=='none' all revoke prior R4 approval", () => {
    const fx = makeFixtureRepo("feat/r4-matrix-cells");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1", GSTACK_CAPY: undefined, GSTACK_APPROVALS_MIRROR: "0" };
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
    const loc = locate({ cwd: fx.repoDir, branch: fx.branch, env: envOn });
    if ("code" in loc) throw new Error(loc.message);

    let seq = 0;
    const mkApproval = (overrides: Record<string, unknown>, offsetMs: number, wordsBy?: string) => {
      seq += 1;
      const row = buildRow(
        {
          ask: `Authorize round 4 #${seq}`,
          words: `Approved bounded round 4 #${seq}`,
          by: "maintainer-alpha",
          scope: `convergence_r4 ${fx.head}`,
          pending: "none",
          outcome: "approved",
          ...overrides,
        } as Parameters<typeof buildRow>[0],
        fx.branch,
        new Date(Date.now() - offsetMs),
      );
      if ("code" in row) throw new Error(row.message);
      return wordsBy ? { ...row, words_by: wordsBy } : row;
    };

    // Cell 1: approved -> pending revokes prior approval
    appendRows(loc, [mkApproval({}, 50_000)]);
    expect(evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" })!.allowed).toBe(true);
    appendRows(loc, [mkApproval({ outcome: "pending", words: "Hold pending review" }, 45_000)]);
    expect(evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" })!.allowed).toBe(false);

    // Cell 2: approved -> standing revokes prior approval and never grants R4
    appendRows(loc, [mkApproval({}, 40_000)]);
    expect(evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" })!.allowed).toBe(true);
    appendRows(loc, [mkApproval({ outcome: "standing", words: "Standing note only" }, 35_000)]);
    expect(evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" })!.allowed).toBe(false);

    // Cell 3: approved -> agent-paraphrased words_by revokes prior approval
    appendRows(loc, [mkApproval({}, 30_000)]);
    expect(evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" })!.allowed).toBe(true);
    appendRows(loc, [mkApproval({}, 25_000, "agent-summary")]);
    expect(evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" })!.allowed).toBe(false);

    // Cell 4: approved -> conditional pending !== 'none' revokes prior approval
    appendRows(loc, [mkApproval({}, 20_000)]);
    expect(evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" })!.allowed).toBe(true);
    appendRows(loc, [mkApproval({ pending: "needs security signoff" }, 15_000)]);
    expect(evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" })!.allowed).toBe(false);
  });

  test("Unified active pilot guard: enforces R4 revocation, dirty tree, persisted rollback_state.active, standalone/shared voices, corrupt-manifest render, and recoverable gh refusals", () => {
    const fx = makeFixtureRepo("feat/active-pilot-guard");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1", GSTACK_CAPY: undefined, GSTACK_APPROVALS_MIRROR: "0" };
    const mainSha = git(fx.repoDir, ["rev-parse", "main"]);

    // 1. Active R4 pilot round: revoking R4 approval or dirtying tree MUST block stage with recoverablePilotRefusal=true
    const r4Out = path.join(fx.stateRoot, "r4-stage");
    fs.mkdirSync(r4Out, { recursive: true });
    const r4MfPath = path.join(r4Out, "pass-manifest.json");
    fs.writeFileSync(r4MfPath, JSON.stringify({
      pass: "p4",
      out: r4Out,
      ledger: path.join(r4Out, "review-ledger.jsonl"),
      diff_base: mainSha,
      bound_head: fx.head,
      bound_tree: fx.tree,
      readers: [
        { reader: "specialist-batched", stage: "specialists", state: "collected" },
        { reader: "red-team", stage: "red-team", state: "pending" },
        { reader: "adversarial-native", stage: "voices", state: "pending" },
      ],
    }));
    fs.writeFileSync(path.join(r4Out, "review-ledger.jsonl"), JSON.stringify({ event: "rendered", reader: "specialist-batched" }) + "\n");

    const r4ActiveRounds: BranchRoundLedger["rounds"] = [
      ...makeTwoCompletedRounds(fx.head, fx.tree),
      { id: "r3", round_kind: "full", source: "dispatch", convergence_pilot: true, head: fx.head, tree: fx.tree, started_at: new Date(Date.now() - 120_000).toISOString(), completed_at: new Date(Date.now() - 90_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:4:bug"], evidence_paths: [] },
      { id: "r4", round_kind: "full", source: "dispatch", convergence_pilot: true, pass_id: "p4", out: r4Out, ledger: path.join(r4Out, "review-ledger.jsonl"), head: fx.head, tree: fx.tree, wtree: fx.tree, started_at: new Date(Date.now() - 30_000).toISOString(), status: "in_progress", blocking_open: [], evidence_paths: [] },
    ];
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, r4ActiveRounds);
    writeConvergenceState(envOn, fx.slug, fx.branch, mkConvergingInput(fx.head, fx.tree, 3));

    // No R4 approval -> stage red-team MUST be blocked (recoverable)
    const r4NoAuth = evaluateDispatchGate(fx.repoDir, envOn, { kind: "stage", stage: "red-team", manifestPath: r4MfPath, base: "main" });
    expect(r4NoAuth!.allowed).toBe(false);
    expect(r4NoAuth!.recoverablePilotRefusal).toBe(true);

    // Grant R4 approval -> stage succeeds; then dirty tree -> stage blocked (recoverable)
    const loc = locate({ cwd: fx.repoDir, branch: fx.branch, env: envOn });
    if ("code" in loc) throw new Error(loc.message);
    const appRow = buildRow({ ask: "R4", words: "Approved R4", by: "maintainer-alpha", scope: `convergence_r4 ${fx.head}`, pending: "none", outcome: "approved" }, fx.branch, new Date(Date.now() - 10_000));
    if ("code" in appRow) throw new Error(appRow.message);
    appendRows(loc, [appRow]);
    expect(evaluateDispatchGate(fx.repoDir, envOn, { kind: "stage", stage: "red-team", manifestPath: r4MfPath, base: "main" })!.allowed).toBe(true);

    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const dirtyStage = 1;\n");
    const r4Dirty = evaluateDispatchGate(fx.repoDir, envOn, { kind: "stage", stage: "red-team", manifestPath: r4MfPath, base: "main" });
    expect(r4Dirty!.allowed).toBe(false);
    expect(r4Dirty!.recoverablePilotRefusal).toBe(true);
    git(fx.repoDir, ["checkout", "--", "app.ts"]);

    // 2. Persisted pilot_config.rollback_state.active=true MUST block stage even when env rollback is unset
    const rolledState = mkConvergingInput(fx.head, fx.tree, 3);
    rolledState.pilot_config.rollback_state = { active: true, triggered_at_utc: new Date().toISOString(), triggered_reasons: ["manual_rollback"], reverted_to_policy: "hard_two_round_cap" };
    writeConvergenceState(envOn, fx.slug, fx.branch, rolledState);
    const r4StateRollback = evaluateDispatchGate(fx.repoDir, envOn, { kind: "stage", stage: "red-team", manifestPath: r4MfPath, base: "main" });
    expect(r4StateRollback!.allowed).toBe(false);
    expect(r4StateRollback!.recoverablePilotRefusal).toBe(true);
    writeConvergenceState(envOn, fx.slug, fx.branch, mkConvergingInput(fx.head, fx.tree, 3));

    // 3. Corrupt manifest render on active pilot round under PILOT=0+ROLLBACK=1 MUST be blocked
    fs.writeFileSync(r4MfPath, "{not-valid-json");
    const envOffRollback = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "0", [CONVERGENCE_ROLLBACK_ENV]: "1" };
    const corruptRender = evaluateDispatchGate(fx.repoDir, envOffRollback, { kind: "render", out: r4Out, manifestPath: r4MfPath, role: "red-team", base: "main" });
    expect(corruptRender!.allowed).toBe(false);

    // 4. Standalone pass --voices & sharedVoicesContinue on completed pilot R3 under PILOT=0+ROLLBACK=1 MUST be blocked
    const r3DoneOut = path.join(fx.stateRoot, "r3-voices");
    fs.mkdirSync(r3DoneOut, { recursive: true });
    const r3DoneMf = path.join(r3DoneOut, "pass-manifest.json");
    fs.writeFileSync(r3DoneMf, JSON.stringify({
      pass: "p3",
      out: r3DoneOut,
      ledger: path.join(r3DoneOut, "review-ledger.jsonl"),
      diff_base: mainSha,
      bound_head: fx.head,
      bound_tree: fx.tree,
      readers: [
        { reader: "specialist-batched", stage: "specialists", state: "collected" },
        { reader: "adversarial-native", stage: "voices", state: "pending" },
      ],
    }));
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, [
      ...makeTwoCompletedRounds("2222222222222222222222222222222222222222", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
      { id: "r3-done", round_kind: "full", source: "dispatch", convergence_pilot: true, pass_id: "p3", out: r3DoneOut, ledger: path.join(r3DoneOut, "review-ledger.jsonl"), head: fx.head, tree: fx.tree, wtree: fx.tree, started_at: new Date(Date.now() - 60_000).toISOString(), completed_at: new Date(Date.now() - 20_000).toISOString(), status: "clean", blocking_open: [], evidence_paths: [] },
    ]);
    const standaloneVoicesBlocked = evaluateDispatchGate(fx.repoDir, envOffRollback, { kind: "pass", voicesOnly: true, nextStep: "voices", base: "main" });
    expect(standaloneVoicesBlocked!.allowed).toBe(false);
    const sharedVoicesBlocked = evaluateDispatchGate(fx.repoDir, envOffRollback, { kind: "stage", stage: "voices", manifestPath: r3DoneMf, base: "main" });
    expect(sharedVoicesBlocked!.allowed).toBe(false);

    // 5. Transient gh error in checkManifestGate stage returns recoverablePilotRefusal=true (never poisons ledger.stops)
    git(fx.repoDir, ["remote", "add", "origin", "https://github.com/demo/active-guard.git"]);
    const failGh = makeFakeGhBin("echo 'gh transient 502' >&2; exit 1");
    const envGhFail = { ...envOn, PATH: `${failGh}:${process.env.PATH ?? ""}` };
    fs.writeFileSync(r4MfPath, JSON.stringify({
      pass: "p4", out: r4Out, ledger: path.join(r4Out, "review-ledger.jsonl"), diff_base: mainSha, bound_head: fx.head, bound_tree: fx.tree,
      readers: [{ reader: "specialist-batched", stage: "specialists", state: "collected" }, { reader: "red-team", stage: "red-team", state: "pending" }],
    }));
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, r4ActiveRounds);
    const ghStageFail = evaluateDispatchGate(fx.repoDir, envGhFail, { kind: "stage", stage: "red-team", manifestPath: r4MfPath, base: "main" });
    expect(ghStageFail!.allowed).toBe(false);
    expect(ghStageFail!.recoverablePilotRefusal).toBe(true);
  });

  test("Pilot retries enforce objective ceilings ($150 cost, 24h wall clock) and persisted rollback_state.active", () => {
    const fx = makeFixtureRepo("feat/retry-ceilings");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" };
    const h1 = fx.head;
    const t1 = fx.tree;
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 3;\n");
    git(fx.repoDir, ["add", "."]);
    git(fx.repoDir, ["commit", "-m", "r2"]);
    const h2 = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const t2 = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 4;\n");
    git(fx.repoDir, ["add", "."]);
    git(fx.repoDir, ["commit", "-m", "r3 fix"]);
    const h3 = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const t3 = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();

    const r3Out = path.join(fx.stateRoot, "r3-retry-lim");
    fs.mkdirSync(r3Out, { recursive: true });
    fs.writeFileSync(path.join(r3Out, "pass-manifest.json"), JSON.stringify({ pass: "p3", out: r3Out, ledger: path.join(r3Out, "review-ledger.jsonl"), diff_base: "main", readers: [{ reader: "specialist", stage: "specialists", state: "failed" }] }));
    fs.writeFileSync(path.join(r3Out, "review-ledger.jsonl"), JSON.stringify({ event: "rendered", reader: "specialist" }) + "\n");

    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, [
      { id: "r1", round_kind: "full", source: "dispatch", head: h1, tree: t1, started_at: new Date(Date.now() - 600_000).toISOString(), completed_at: new Date(Date.now() - 480_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:1:bug", "app.ts:2:bug", "app.ts:3:bug", "app.ts:4:bug"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: h2, tree: t2, started_at: new Date(Date.now() - 300_000).toISOString(), completed_at: new Date(Date.now() - 180_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:3:bug", "app.ts:4:bug"], evidence_paths: [] },
      { id: "r3-inc", round_kind: "full", source: "dispatch", convergence_pilot: true, head: h3, tree: t3, wtree: t3, out: r3Out, ledger: path.join(r3Out, "review-ledger.jsonl"), started_at: new Date(Date.now() - 30_000).toISOString(), status: "in_progress", blocking_open: [], evidence_paths: [] },
    ]);
    const st = mkConvergingInput(h2, t2, 2);
    st.rounds[0]!.evaluated_head_sha = h1;
    st.rounds[0]!.evaluated_tree_sha = t1;
    for (const f of st.rounds[0]!.findings) if (f.evidence) f.evidence.revision_sha = h1;
    writeConvergenceState(envOn, fx.slug, fx.branch, st);

    // 1. Over cost ceiling ($200 > $150) MUST refuse retry-incomplete
    const overCost = evaluateDispatchGate(fx.repoDir, { ...envOn, GSTACK_OBJECTIVE_COST_USD: "200" }, { kind: "pass", nextStep: "full", pass: 2, last: "full", base: "main" });
    expect(overCost!.allowed).toBe(false);
    expect(overCost!.mode).toBe("blocked");

    // 2. Persisted rollback_state.active=true MUST refuse retry-incomplete
    const rolled = structuredClone(st);
    rolled.pilot_config.rollback_state = { active: true, triggered_at_utc: new Date().toISOString(), triggered_reasons: ["manual"], reverted_to_policy: "hard_two_round_cap" };
    writeConvergenceState(envOn, fx.slug, fx.branch, rolled);
    const overRollback = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 2, last: "full", base: "main" });
    expect(overRollback!.allowed).toBe(false);
    expect(overRollback!.mode).toBe("blocked");

    // 3. Objective age > 24h MUST refuse retry-incomplete
    const expired = structuredClone(st);
    expired.lineage.objective_started_at_utc = new Date(Date.now() - 26 * 3_600_000).toISOString();
    writeConvergenceState(envOn, fx.slug, fx.branch, expired);
    const overAge = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 2, last: "full", base: "main" });
    expect(overAge!.allowed).toBe(false);
    expect(overAge!.mode).toBe("blocked");

    // 4. Within limits -> retry-incomplete still succeeds!
    writeConvergenceState(envOn, fx.slug, fx.branch, st);
    const validRetry = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 2, last: "full", base: "main" });
    expect(validRetry!.allowed).toBe(true);
    expect(validRetry!.mode).toBe("retry-incomplete");
  });

  test("Shadow cost reconciles newer env and per-round cost observations with live clamping", () => {
    const fx = makeFixtureRepo("feat/shadow-cost-clamp");
    writeLedgerRounds(fx.repoDir, fx.env, fx.branch, fx.slug, makeTwoCompletedRounds(fx.head, fx.tree));
    const st = mkConvergingInput(fx.head, fx.tree, 2);
    writeConvergenceState(fx.env, fx.slug, fx.branch, st);
    const summary = readBranchRoundSummary(fx.repoDir, fx.env)!;
    const ledger = readBranchRoundLedger(summary.file, summary.branch, summary.slug);

    const entry = recordShadowConvergenceTelemetry(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_COST_USD: "200" }, {
      summary, ledger, eventKind: "plan", nextStep: "stop", standingAllowed: false, standingMode: "blocked",
    });
    expect(entry).not.toBeNull();
    expect(entry!.cost.observed).toBe(true);
    expect(entry!.cost.decision_point_cumulative_list_usd).toBe(200);
    expect(entry!.shadow_evaluation.would_decision).toBe("stop_objective_cost_ceiling");
  });

  test("Rollback=1, Pass 1, and offline recordExternalPrHistory do not fail closed on offline gh", () => {
    const fx = makeFixtureRepo("feat/offline-rollback");
    git(fx.repoDir, ["remote", "add", "origin", "https://github.com/demo/offline.git"]);
    const failGh = makeFakeGhBin("echo 'gh offline' >&2; exit 1");

    // 1. Pass 1 (rounds=0 < cap) with PILOT=1 and offline gh -> hydrate & recordExternalPrHistory succeed
    const envPilotOffline = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1", PATH: `${failGh}:${process.env.PATH ?? ""}` };
    expect(hydrateExternalPrHistory(fx.repoDir, "main", envPilotOffline).persistError).toBeUndefined();
    expect(recordExternalPrHistory(fx.repoDir, envPilotOffline, { priorRounds: 1, priorFull: 1 }).ok).toBe(true);

    // 2. At rounds=2 with PILOT=1 + ROLLBACK=1 and offline gh -> instant rollback restores standing offline behavior
    writeLedgerRounds(fx.repoDir, fx.env, fx.branch, fx.slug, makeTwoCompletedRounds(fx.head, fx.tree));
    const envRollbackOffline = { ...envPilotOffline, [CONVERGENCE_ROLLBACK_ENV]: "1" };
    expect(hydrateExternalPrHistory(fx.repoDir, "main", envRollbackOffline).persistError).toBeUndefined();
    expect(recordExternalPrHistory(fx.repoDir, envRollbackOffline, { priorRounds: 2, priorFull: 2 }).ok).toBe(true);

    // 3. At rounds=2 with PILOT=1 (no rollback) and offline gh -> recordExternalPrHistory still succeeds (so ship-receipt stop can write local stop lock), while hydrateExternalPrHistory fails closed
    expect(recordExternalPrHistory(fx.repoDir, envPilotOffline, { priorRounds: 2, priorFull: 2 }).ok).toBe(true);
    expect(hydrateExternalPrHistory(fx.repoDir, "main", envPilotOffline).persistError).toBeTruthy();
  }, 20_000);

  test("hydrateExternalPrHistory under PILOT=1 does not double-count local rounds already in open PR runs block", () => {
    const fx = makeFixtureRepo("feat/no-double-count");
    git(fx.repoDir, ["remote", "add", "origin", "https://github.com/demo/nodup.git"]);
    const h1 = fx.head;
    const t1 = fx.tree;
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 3;\n");
    git(fx.repoDir, ["add", "."]);
    git(fx.repoDir, ["commit", "-m", "r2"]);
    const h2 = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const t2 = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();

    writeLedgerRounds(fx.repoDir, fx.env, fx.branch, fx.slug, [
      { id: "r1", round_kind: "full", source: "dispatch", run: "run-local-1", head: h1, tree: t1, started_at: new Date(Date.now() - 300_000).toISOString(), completed_at: new Date(Date.now() - 240_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:1:bug", "app.ts:2:bug", "app.ts:3:bug", "app.ts:4:bug"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", run: "run-local-1", head: h2, tree: t2, started_at: new Date(Date.now() - 120_000).toISOString(), completed_at: new Date(Date.now() - 60_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:3:bug", "app.ts:4:bug"], evidence_paths: [] },
    ]);
    const st = mkConvergingInput(h2, t2, 2);
    st.rounds[0]!.evaluated_head_sha = h1;
    st.rounds[0]!.evaluated_tree_sha = t1;
    for (const f of st.rounds[0]!.findings) if (f.evidence) f.evidence.revision_sha = h1;
    writeConvergenceState(fx.env, fx.slug, fx.branch, st);

    const prBodyFile = path.join(fx.stateRoot, "pr-matching-local.json");
    fs.writeFileSync(prBodyFile, JSON.stringify({
      body: [
        "Summary.",
        "```gstack-receipt-runs",
        JSON.stringify({ run: "run-local-1", head: h2, status: "started", review_loop: { passes: 2, rounds: 2 } }),
        "```",
      ].join("\n"),
    }));
    const ghDir = makeFakeGhBin(`if [ "$1" = "pr" ] && [ "$2" = "list" ]; then echo "55 OPEN"; exit 0; fi; cat "${prBodyFile}"`);
    const envOnGh = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1", PATH: `${ghDir}:${process.env.PATH ?? ""}` };

    const hyd = hydrateExternalPrHistory(fx.repoDir, "main", envOnGh, { pass: 2, last: "full" });
    expect(hyd.persistError).toBeUndefined();
    expect(hyd.priorRounds).toBe(0);
    expect(hyd.summary!.rounds).toBe(2);
    const loc = branchRoundsPath(fx.repoDir, envOnGh, fx.branch);
    expect(readBranchRoundLedger(loc.file, fx.branch, fx.slug).external_prior_rounds).toBeUndefined();

    // Full CLI dispatch pass --pass p3 MUST admit R3 (NOT inflate to 4 and cap-lock!)
    const outDir = path.join(fx.stateRoot, "p3-out");
    const disp = spawnSync(
      REVIEW_DISPATCH_BIN,
      ["pass", "--base", "main", "--out", outDir, "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 45_000, env: envOnGh },
    );
    expect(disp.status, disp.stdout + disp.stderr).toBe(0);
    const ledgerAfter = readBranchRoundLedger(loc.file, fx.branch, fx.slug);
    expect(ledgerAfter.rounds.length).toBe(3);
    expect(ledgerAfter.rounds[2]!.convergence_pilot).toBe(true);
    expect(ledgerAfter.stops.length).toBe(0);
  }, 60_000);

  test("Convergence pilot plan on docs-class PR with numeric claims dispatches reviewers (including outside-voice) instead of empty dispatches[]", () => {
    const fx = makeFixtureRepo("feat/docs-numbers-pilot");
    // Reset branch so ONLY a docs file with numeric claims changed vs main
    git(fx.repoDir, ["reset", "--hard", "main"]);
    fs.writeFileSync(path.join(fx.repoDir, "README.md"), "# Benchmarks\n\nLatency dropped 42.5% from 120ms to 69ms across 1,000 requests.\n");
    git(fx.repoDir, ["add", "."]);
    git(fx.repoDir, ["commit", "-m", "docs with benchmark numbers"]);
    const h2 = git(fx.repoDir, ["rev-parse", "HEAD"]).toLowerCase();
    const t2 = git(fx.repoDir, ["rev-parse", "HEAD^{tree}"]).toLowerCase();

    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" };
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, makeTwoCompletedRounds(h2, t2));
    writeConvergenceState(envOn, fx.slug, fx.branch, mkConvergingInput(h2, t2, 2));

    const planRes = spawnSync(
      REVIEW_PLAN_BIN,
      ["--base", "main", "--pass", "2", "--last", "full", "--blocking-open", "--json"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000, env: envOn },
    );
    expect(planRes.status, planRes.stderr).toBe(0);
    const pj = JSON.parse(planRes.stdout ?? "{}") as { class: string; next: { step: string }; dispatches: Array<{ role: string }>; branch_round_cap: { mode: string; blocked: boolean } };
    expect(pj.class).toBe("docs");
    expect(pj.next.step).toBe("full");
    expect(pj.branch_round_cap.mode).toBe("convergence-pilot");
    expect(pj.branch_round_cap.blocked).toBe(false);
    expect(pj.dispatches.length).toBeGreaterThan(0);
    expect(pj.dispatches.some((d) => d.role === "outside-voice")).toBe(true);
  }, 45_000);

  test("Authoritative cross-check: fails closed on review-log CRITICAL, unlocated_blocking, omitted/downgraded blocker, or clean latest round", () => {
    const fx = makeFixtureRepo("feat/authoritative-crosscheck");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" };

    // 1. Clean latest round with zero unresolved blockers -> MUST fail closed even if state claims open blockers
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, [
      { id: "r1", round_kind: "full", source: "dispatch", head: "1111111111111111111111111111111111111111", tree: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", started_at: new Date(Date.now() - 300_000).toISOString(), completed_at: new Date(Date.now() - 240_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:1:bug"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: fx.head, tree: fx.tree, started_at: new Date(Date.now() - 120_000).toISOString(), completed_at: new Date(Date.now() - 60_000).toISOString(), status: "clean", blocking_open: [], evidence_paths: [] },
    ]);
    writeConvergenceState(envOn, fx.slug, fx.branch, mkConvergingInput(fx.head, fx.tree, 2));
    const gClean = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 2, last: "full", base: "main" });
    expect(gClean!.allowed).toBe(false);

    // 2. Authoritative CRITICAL codex-review finding in review-log omitted from convergence-state.json -> MUST fail closed
    const rounds = makeTwoCompletedRounds(fx.head, fx.tree);
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, rounds);
    const loc = branchRoundsPath(fx.repoDir, envOn, fx.branch);
    fs.writeFileSync(loc.reviewLog, JSON.stringify({
      skill: "codex-review",
      via: "ship",
      status: "issues_found",
      timestamp: new Date(Date.now() - 30_000).toISOString(),
      commit: fx.head.slice(0, 8),
      commit_full: fx.head,
      review_binding: { head: fx.head, tree: fx.tree, wtree: fx.tree, dirty: false },
      findings: [{ fingerprint: "auth.ts:1:security-rce", severity: "CRITICAL", blocking: true, action: "open" }],
    }) + "\n");
    const gCrit = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 2, last: "full", blockingOpen: true, base: "main" });
    expect(gCrit!.allowed).toBe(false);
    expect(gCrit!.summary.unresolved_blockers).toContain("auth.ts:1:security-rce");

    // 3. unlocated_blocking on round 2 -> MUST fail closed
    fs.rmSync(loc.reviewLog, { force: true });
    const roundsUnloc = makeTwoCompletedRounds(fx.head, fx.tree);
    roundsUnloc[1]!.unlocated_blocking = true;
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, roundsUnloc);
    const gUnloc = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 2, last: "full", blockingOpen: true, base: "main" });
    expect(gUnloc!.allowed).toBe(false);

    // 4. Authoritative open blocker in summary.unresolved_blockers omitted or downgraded to cosmetic in convergence-state.json -> MUST fail closed
    const roundsOmit = makeTwoCompletedRounds(fx.head, fx.tree);
    roundsOmit[1]!.blocking_open = ["app.ts:3:bug", "app.ts:4:bug", "security.ts:9:missing-check"];
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, roundsOmit);
    const gOmit = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 2, last: "full", blockingOpen: true, base: "main" });
    expect(gOmit!.allowed).toBe(false);
  });

  test("Live R4 Captain approval recorded after state timestamp (including ms skew) succeeds; future-dated approval fails anti-hindsight", () => {
    const fx = makeFixtureRepo("feat/r4-live-clock");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1", GSTACK_CAPY: undefined, GSTACK_APPROVALS_MIRROR: "0" };
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, [
      ...makeTwoCompletedRounds(fx.head, fx.tree),
      { id: "r3", round_kind: "full", source: "dispatch", head: fx.head, tree: fx.tree, started_at: new Date(Date.now() - 180_000).toISOString(), completed_at: new Date(Date.now() - 120_000).toISOString(), status: "issues_found", blocking_open: ["app.ts:4:bug"], evidence_paths: [] },
    ]);
    // State decision_timestamp_utc truncated to whole second 10s ago; approval recorded 512ms later (still 9.5s before now)
    const baseSec = Math.floor((Date.now() - 10_000) / 1000) * 1000;
    const state = mkConvergingInput(fx.head, fx.tree, 3, {
      decision_timestamp_utc: new Date(baseSec).toISOString().replace(".000Z", "Z"),
    });
    state.rounds[0]!.evaluated_at_utc = new Date(baseSec - 120_000).toISOString();
    state.rounds[1]!.evaluated_at_utc = new Date(baseSec - 60_000).toISOString();
    state.rounds[2]!.evaluated_at_utc = new Date(baseSec - 30_000).toISOString();
    state.captain_authorization!.authorized_at_utc = new Date(baseSec - 1_000).toISOString();
    writeConvergenceState(envOn, fx.slug, fx.branch, state);

    const loc = locate({ cwd: fx.repoDir, branch: fx.branch, env: envOn });
    if ("code" in loc) throw new Error(loc.message);
    const liveApproval = buildRow(
      { ask: "Authorize R4", words: "Approved R4 after state write", by: "maintainer-alpha", scope: `convergence_r4 ${fx.head}`, pending: "none", outcome: "approved" },
      fx.branch,
      new Date(baseSec + 512),
    );
    if ("code" in liveApproval) throw new Error(liveApproval.message);
    appendRows(loc, [liveApproval]);

    const gOk = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" });
    expect(gOk!.allowed).toBe(true);
    expect(gOk!.convergence?.decision).toBe("allow_captain_r4");

    // Future-dated approval (> now + 5s) MUST still fail closed with stop_anti_hindsight_violation
    const futureApproval = buildRow(
      { ask: "Authorize R4 future", words: "Future timestamp", by: "maintainer-alpha", scope: `convergence_r4 ${fx.head}`, pending: "none", outcome: "approved" },
      fx.branch,
      new Date(Date.now() + 60_000),
    );
    if ("code" in futureApproval) throw new Error(futureApproval.message);
    appendRows(loc, [futureApproval]);
    const gFuture = evaluateDispatchGate(fx.repoDir, envOn, { kind: "pass", nextStep: "full", pass: 3, last: "full", blockingOpen: true, base: "main" });
    expect(gFuture!.allowed).toBe(false);
    expect(gFuture!.lines.some((l) => l.includes("anti_hindsight_violation"))).toBe(true);
  });

  test("gstack-review-plan counts hosted PR prior rounds and closed-PR stop marks before authorizing pilot R3", () => {
    const fx = makeFixtureRepo("feat/hosted-prior-and-closed-stop");
    git(fx.repoDir, ["remote", "add", "origin", "https://github.com/demo/hosted-counts.git"]);
    writeLedgerRounds(fx.repoDir, fx.env, fx.branch, fx.slug, makeTwoCompletedRounds(fx.head, fx.tree));
    writeConvergenceState(fx.env, fx.slug, fx.branch, mkConvergingInput(fx.head, fx.tree, 2));

    // Part A: 2 local rounds + 2 earlier unmatched hosted PR rounds (= 4 cumulative) -> MUST block with hard_stop_after_r4
    const priorPrFile = path.join(fx.stateRoot, "pr-2-prior.json");
    fs.writeFileSync(priorPrFile, JSON.stringify({
      body: [
        "Prior ship run.",
        "```gstack-receipt-runs",
        JSON.stringify({ run: "older-ship-1", head: "3333333333333333333333333333333333333333", review_loop: { passes: 2, rounds: 2 } }),
        "```",
      ].join("\n"),
    }));
    const ghPrior = makeFakeGhBin(`if [ "$1" = "pr" ] && [ "$2" = "list" ]; then echo "77 OPEN"; exit 0; fi; cat "${priorPrFile}"`);
    const envPrior = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1", PATH: `${ghPrior}:${process.env.PATH ?? ""}` };

    const planPrior = spawnSync(
      REVIEW_PLAN_BIN,
      ["--base", "main", "--pass", "2", "--last", "full", "--blocking-open", "--json"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000, env: envPrior },
    );
    expect(planPrior.status, planPrior.stderr).toBe(0);
    const pjPrior = JSON.parse(planPrior.stdout ?? "{}") as { next: { step: string }; branch_round_cap: { blocked: boolean; rounds: number; lines: string[] } };
    expect(pjPrior.next.step).toBe("stop");
    expect(pjPrior.branch_round_cap.blocked).toBe(true);
    expect(pjPrior.branch_round_cap.rounds).toBe(4);
    expect(pjPrior.branch_round_cap.lines.some((l) => l.includes("hard_stop_after_r4"))).toBe(true);

    // Part B: Closed PR #70 carries mark:"stop" while new open PR #78 has no stop -> MUST lock prior_r171_stop_locked
    const openCleanFile = path.join(fx.stateRoot, "pr-78-open.json");
    const closedStopFile = path.join(fx.stateRoot, "pr-70-closed.json");
    fs.writeFileSync(openCleanFile, JSON.stringify({ body: "Fresh open PR with no stop mark." }));
    fs.writeFileSync(closedStopFile, JSON.stringify({
      body: [
        "Stopped earlier PR.",
        "```gstack-receipt-runs",
        JSON.stringify({ run: "old-stopped-run", mark: "stop", head: fx.head, tree: fx.tree, passes: 2 }),
        "```",
      ].join("\n"),
    }));
    const ghClosedStop = makeFakeGhBin(`if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  if echo "$*" | grep -q -- "--state all"; then
    printf "78 OPEN\n70 CLOSED\n"
  else
    echo "78"
  fi
  exit 0
fi
if [ "$3" = "70" ]; then cat "${closedStopFile}"; else cat "${openCleanFile}"; fi`);
    const envClosedStop = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1", PATH: `${ghClosedStop}:${process.env.PATH ?? ""}` };

    const planClosed = spawnSync(
      REVIEW_PLAN_BIN,
      ["--base", "main", "--pass", "2", "--last", "full", "--blocking-open", "--json"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000, env: envClosedStop },
    );
    expect(planClosed.status, planClosed.stderr).toBe(0);
    const pjClosed = JSON.parse(planClosed.stdout ?? "{}") as { next: { step: string }; branch_round_cap: { blocked: boolean; lines: string[] } };
    expect(pjClosed.next.step).toBe("stop");
    expect(pjClosed.branch_round_cap.blocked).toBe(true);
    expect(pjClosed.branch_round_cap.lines.some((l) => l.includes("prior_r171_stop_locked"))).toBe(true);
  }, 45_000);

  test("gstack-review-dispatch CLI: recoverable dirty refusal skips cap-refusal & deduplicates shadow, then clean tree admits R3; render transient refusal skips cap-refusal", () => {
    const fx = makeFixtureRepo("feat/dispatch-cli-pilot");
    const envOn = { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" };
    writeLedgerRounds(fx.repoDir, envOn, fx.branch, fx.slug, makeTwoCompletedRounds(fx.head, fx.tree));
    writeConvergenceState(envOn, fx.slug, fx.branch, mkConvergingInput(fx.head, fx.tree, 2));

    // 1. Dirty tree -> pass exits 3, writes 0 ledger.stops, writes exactly 1 deduplicated shadow record
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const dirtyCli = true;\n");
    const outDirty = path.join(fx.stateRoot, "cli-dirty");
    const dirtyRes = spawnSync(
      REVIEW_DISPATCH_BIN,
      ["pass", "--base", "main", "--out", outDirty, "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 45_000, env: envOn },
    );
    expect(dirtyRes.status).toBe(3);
    const loc = branchRoundsPath(fx.repoDir, envOn, fx.branch);
    expect(readBranchRoundLedger(loc.file, fx.branch, fx.slug).stops.length).toBe(0);
    expect(readShadowEntries(envOn, fx.slug, fx.branch).length).toBe(1);

    // 2. Clean tree -> pass exits 0, admits R3 with convergence_pilot=true, writes 1 more shadow record (total 2)
    git(fx.repoDir, ["checkout", "--", "app.ts"]);
    const outClean = path.join(fx.stateRoot, "cli-clean");
    const cleanRes = spawnSync(
      REVIEW_DISPATCH_BIN,
      ["pass", "--base", "main", "--out", outClean, "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 45_000, env: envOn },
    );
    expect(cleanRes.status, cleanRes.stdout + cleanRes.stderr).toBe(0);
    const ledgerAfter = readBranchRoundLedger(loc.file, fx.branch, fx.slug);
    expect(ledgerAfter.rounds.length).toBe(3);
    expect(ledgerAfter.rounds[2]!.convergence_pilot).toBe(true);
    expect(ledgerAfter.stops.length).toBe(0);
    const shadowsAfter = readShadowEntries(envOn, fx.slug, fx.branch);
    expect(shadowsAfter.filter((s) => s.event_kind === "plan").length).toBe(2);
    expect(shadowsAfter.filter((s) => s.event_kind === "pass").length).toBe(1);

    // 3. render on active pilot round with ROLLBACK=1 MUST NOT poison ledger.stops
    const renderRollback = spawnSync(
      REVIEW_DISPATCH_BIN,
      ["render", "--role", "red-team", "--out", outClean, "--base", "main"],
      { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000, env: { ...envOn, [CONVERGENCE_ROLLBACK_ENV]: "1" } },
    );
    expect(renderRollback.status).toBe(3);
    expect(readBranchRoundLedger(loc.file, fx.branch, fx.slug).stops.length).toBe(0);
  }, 60_000);
});


