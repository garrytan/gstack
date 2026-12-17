/**
 * Value: protects=post-convergence clean-pass new-HEAD fix-pass admission in branch review
 * dispatch, convergence bridge, and convergence evaluator; fails_when=a post-CI commit advancing
 * HEAD after a clean converged pass (blocking=0 / prevOpen=0) is falsely blocked, or when a
 * non-clean pass (prevOpen>0), same-HEAD/empty-tree/dirty-tree, fixed2 opt-out, stop lock,
 * critical defect, regression, scope drift, or unaccounted external round bypasses fail-closed
 * stops; why_new=isolates post-convergence new-HEAD admission and negative controls across
 * evaluateDispatchGate, evaluateLiveConvergenceGate, and evaluateConvergence; seam=
 * lib/branch-review-rounds.ts, lib/review-convergence-bridge.ts, lib/review-convergence.ts;
 * no_claim=live GitHub API or LLM providers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { evaluateDispatchGate, readBranchRoundSummary } from "../lib/branch-review-rounds";
import { buildPilotPolicyConfig, evaluateConvergence, type DecisionPointInput } from "../lib/review-convergence";

const tmps: string[] = [];

afterEach(() => {
  for (const dir of tmps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function initTestRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "post-conv-fix-"));
  tmps.push(tmp);
  const repo = path.join(tmp, "repo");
  const stateRoot = path.join(tmp, "state");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  const git = (args: string[]) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 15_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(["init", "-b", "main"]);
  git(["remote", "add", "origin", "https://github.com/example/post-conv-test.git"]);
  git(["config", "user.name", "Test Author"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n");
  git(["add", "."]);
  git(["commit", "-m", "init"]);
  git(["checkout", "-b", "feat/post-ci-fix"]);
  const commits: Array<{ head: string; tree: string }> = [];
  for (let i = 1; i <= 4; i += 1) {
    fs.writeFileSync(path.join(repo, "app.ts"), `export const v = ${i + 1};\n`);
    git(["add", "."]);
    git(["commit", "-m", `c${i}`]);
    commits.push({ head: git(["rev-parse", "HEAD"]), tree: git(["rev-parse", "HEAD^{tree}"]) });
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_PROJECT_SLUG: "example-post-conv-test",
    GSTACK_REVIEW_CAP_MODE: undefined,
    GSTACK_REVIEW_CONVERGENCE_PILOT: undefined,
    GSTACK_CONVERGENCE_DISABLED: undefined,
    GSTACK_REVIEW_CONVERGENCE_ROLLBACK: undefined,
  };
  return { tmp, repo, env, commits, git };
}

function mkConvergenceInput(
  rounds: DecisionPointInput["rounds"],
  currentHead: string,
  currentTree: string,
): DecisionPointInput {
  const t0 = new Date(Date.now() - 120_000).toISOString();
  const nowIso = new Date().toISOString();
  return {
    schema_version: "2.0.0",
    decision_timestamp_utc: nowIso,
    current_head_sha: currentHead,
    current_tree_sha: currentTree,
    lineage: {
      objective_id: "obj-post-conv-1",
      owner_captain: "maintainer-alpha",
      current_pr_ref: "example/repo#42",
      supersedes_ref: null,
      material_redesign_declared: false,
      inherited_reproducers: [],
      prior_r171_stop_locked: false,
      predecessor_attempts: [],
      objective_started_at_utc: t0,
      current_pr_review_cost_usd: 1,
      current_pr_implementation_cost_usd: 1,
      current_pr_elapsed_wall_seconds: 120,
    },
    rounds,
    captain_authorization: null,
    ship_gates: {
      mandatory_reviews_complete: true,
      exact_final_code_verified: true,
      required_ci_green: true,
      hard_holds_clear: true,
      native_decisions_clear: true,
    },
    pilot_config: buildPilotPolicyConfig({ pilot_enabled: true }, {}),
  };
}

describe("post-convergence clean-pass new-HEAD fix-pass admission", () => {
  test("admits render, plan, and pass when prior completed pass closed clean (blocking=0) and a new commit advances HEAD", () => {
    const { repo, env, commits } = initTestRepo();
    const [c1, c2, c3] = commits;
    const initSum = readBranchRoundSummary(repo, env, { base: "main" })!;
    fs.mkdirSync(path.dirname(initSum.file), { recursive: true });
    const t0 = new Date(Date.now() - 60_000).toISOString();
    const t1 = new Date(Date.now() - 40_000).toISOString();
    const t2 = new Date(Date.now() - 20_000).toISOString();
    fs.writeFileSync(initSum.file, JSON.stringify({
      v: 1,
      branch: "feat/post-ci-fix",
      slug: initSum.slug,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: c1!.head, tree: c1!.tree, started_at: t0, completed_at: t0, status: "issues_found", blocking_open: ["app.ts:1"], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: c2!.head, tree: c2!.tree, started_at: t1, completed_at: t1, status: "issues_found", blocking_open: ["app.ts:1"], evidence_paths: [] },
        { id: "r3", round_kind: "full", source: "dispatch", head: c3!.head, tree: c3!.tree, started_at: t2, completed_at: t2, status: "clean", blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2));

    for (const opts of [
      { kind: "render" as const, role: "red-team", base: "main" },
      { kind: "plan" as const, base: "main" },
      { kind: "pass" as const, base: "main" },
    ]) {
      const gate = evaluateDispatchGate(repo, env, opts);
      expect(gate).not.toBeNull();
      expect(gate!.allowed).toBe(true);
      expect(gate!.mode).toBe("convergence-continue");
      expect(gate!.convergenceRound).toBe(4);
      expect(gate!.lines.join("\n")).toContain("decision=post_convergence_new_head");
    }
  });

  test("evaluateConvergence admits a fix pass when prevOpen === 0 and a new HEAD commit introduces a non-critical substantive finding", () => {
    const h1 = "1".repeat(40);
    const t1 = "a".repeat(40);
    const h2 = "2".repeat(40);
    const t2 = "b".repeat(40);
    const h3 = "3".repeat(40);
    const t3 = "c".repeat(40);
    const ts1 = new Date(Date.now() - 90_000).toISOString();
    const ts2 = new Date(Date.now() - 60_000).toISOString();
    const ts3 = new Date(Date.now() - 30_000).toISOString();

    const conv = evaluateConvergence(mkConvergenceInput([
      {
        round_number: 1, pr_ref: "example/repo#42", evaluated_head_sha: h1, evaluated_tree_sha: t1, evaluated_at_utc: ts1,
        scope_drift_detected: false,
        findings: [{
          finding_id: "f1", root_cause_id: "rc-initial", severity: "high", classification: "substantive_blocker", status: "open",
          is_regression: false,
          evidence: { revision_sha: h1, reproducer_type: "failing_regression_test", reproducer_ref: "test/app.test.ts:1", verification_receipt: "bun test failed" },
        }],
      },
      {
        round_number: 2, pr_ref: "example/repo#42", evaluated_head_sha: h2, evaluated_tree_sha: t2, evaluated_at_utc: ts2,
        scope_drift_detected: false,
        findings: [{
          finding_id: "f1-closed", root_cause_id: "rc-initial", severity: "high", classification: "substantive_blocker", status: "verified_closed",
          is_regression: false,
          evidence: { revision_sha: h2, reproducer_type: "failing_regression_test", reproducer_ref: "test/app.test.ts:1", verification_receipt: "bun test passed" },
        }],
      },
      {
        round_number: 3, pr_ref: "example/repo#42", evaluated_head_sha: h3, evaluated_tree_sha: t3, evaluated_at_utc: ts3,
        scope_drift_detected: false,
        findings: [{
          finding_id: "f3-new", root_cause_id: "rc-post-ci", severity: "medium", classification: "substantive_blocker", status: "open",
          is_regression: false,
          evidence: { revision_sha: h3, reproducer_type: "failing_regression_test", reproducer_ref: "test/app.test.ts:20", verification_receipt: "bun test failed" },
        }],
      },
    ], h3, t3));

    expect(conv.allow_continue).toBe(true);
    expect(conv.decision).toBe("allow_converging_continue");
    expect(conv.next_allowed_round).toBe(4);
    expect(conv.stop_reasons).toEqual([]);
  });

  test("negative control: preserves fail-closed stops when prevOpen > 0 in both dispatch gate and evaluateConvergence", () => {
    const { repo, env, commits } = initTestRepo();
    const [c1, c2, c3, c4] = commits;
    const initSum = readBranchRoundSummary(repo, env, { base: "main" })!;
    fs.mkdirSync(path.dirname(initSum.file), { recursive: true });
    const t0 = new Date(Date.now() - 60_000).toISOString();
    const t1 = new Date(Date.now() - 40_000).toISOString();
    const t2 = new Date(Date.now() - 20_000).toISOString();
    fs.writeFileSync(initSum.file, JSON.stringify({
      v: 1,
      branch: "feat/post-ci-fix",
      slug: initSum.slug,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: c1!.head, tree: c1!.tree, started_at: t0, completed_at: t0, status: "issues_found", blocking_open: ["app.ts:1"], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: c2!.head, tree: c2!.tree, started_at: t1, completed_at: t1, status: "issues_found", blocking_open: ["app.ts:1"], evidence_paths: [] },
        { id: "r3", round_kind: "full", source: "dispatch", head: c3!.head, tree: c3!.tree, started_at: t2, completed_at: t2, status: "issues_found", blocking_open: ["app.ts:1"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2));

    const gate = evaluateDispatchGate(repo, env, { kind: "render", role: "red-team", base: "main" });
    expect(gate).not.toBeNull();
    expect(gate!.allowed).toBe(false);
    expect(gate!.mode).toBe("blocked");

    const conv = evaluateConvergence(mkConvergenceInput([
      {
        round_number: 1, pr_ref: "example/repo#42", evaluated_head_sha: c3!.head, evaluated_tree_sha: c3!.tree, evaluated_at_utc: t1,
        scope_drift_detected: false,
        findings: [{
          finding_id: "f1", root_cause_id: "rc-race", severity: "high", classification: "substantive_blocker", status: "open",
          is_regression: false,
          evidence: { revision_sha: c3!.head, reproducer_type: "failing_regression_test", reproducer_ref: "test/app.test.ts:1", verification_receipt: "bun test failed" },
        }],
      },
      {
        round_number: 2, pr_ref: "example/repo#42", evaluated_head_sha: c4!.head, evaluated_tree_sha: c4!.tree, evaluated_at_utc: t2,
        scope_drift_detected: false,
        findings: [{
          finding_id: "f2", root_cause_id: "rc-race", severity: "high", classification: "substantive_blocker", status: "open",
          is_regression: false,
          evidence: { revision_sha: c4!.head, reproducer_type: "failing_regression_test", reproducer_ref: "test/app.test.ts:1", verification_receipt: "bun test failed" },
        }],
      },
    ], c4!.head, c4!.tree));

    expect(conv.allow_continue).toBe(false);
    expect(conv.decision).toBe("stop_captain_rescope");
    expect(conv.stop_reasons).toContain("closures_not_greater_than_new");
    expect(conv.stop_reasons).toContain("severity_not_falling");
  });

  test("negative controls: blocks fixed2 opt-out, permanent stop lock, dirty tree, same HEAD, empty tree, blockingOpen, external rounds, and hard convergence stops", () => {
    const { repo, env, commits } = initTestRepo();
    const [c1, c2, c3, c4] = commits;
    const initSum = readBranchRoundSummary(repo, env, { base: "main" })!;
    fs.mkdirSync(path.dirname(initSum.file), { recursive: true });
    const t0 = new Date(Date.now() - 60_000).toISOString();
    const t1 = new Date(Date.now() - 40_000).toISOString();
    const t2 = new Date(Date.now() - 20_000).toISOString();

    const writeCleanR3 = (extra: Record<string, unknown> = {}) => {
      fs.writeFileSync(initSum.file, JSON.stringify({
        v: 1,
        branch: "feat/post-ci-fix",
        slug: initSum.slug,
        rounds: [
          { id: "r1", round_kind: "full", source: "dispatch", head: c1!.head, tree: c1!.tree, started_at: t0, completed_at: t0, status: "issues_found", blocking_open: ["app.ts:1"], evidence_paths: [] },
          { id: "r2", round_kind: "full", source: "dispatch", head: c2!.head, tree: c2!.tree, started_at: t1, completed_at: t1, status: "issues_found", blocking_open: ["app.ts:1"], evidence_paths: [] },
          { id: "r3", round_kind: "full", source: "dispatch", head: c3!.head, tree: c3!.tree, started_at: t2, completed_at: t2, status: "clean", blocking_open: [], evidence_paths: [] },
        ],
        stops: [],
        ...extra,
      }, null, 2));
    };

    // 1. Explicit fixed2 opt-out must still refuse
    writeCleanR3();
    const fixed2Gate = evaluateDispatchGate(repo, { ...env, GSTACK_REVIEW_CAP_MODE: "fixed2" }, { kind: "render", role: "red-team", base: "main" });
    expect(fixed2Gate?.allowed).toBe(false);
    expect(fixed2Gate?.reversibleOptOut).toBe(true);

    // 2. --blocking-open must still refuse
    const blockingOpenGate = evaluateDispatchGate(repo, env, { kind: "render", role: "red-team", base: "main", blockingOpen: true });
    expect(blockingOpenGate?.allowed).toBe(false);

    // 3. Unaccounted external prior round must still refuse
    writeCleanR3({ external_prior_rounds: 1 });
    const extGate = evaluateDispatchGate(repo, env, { kind: "render", role: "red-team", base: "main" });
    expect(extGate?.allowed).toBe(false);

    // 4. Permanent stop lock must still refuse
    writeCleanR3({
      stops: [{
        at: t2, head: c3!.head, tree: c3!.tree, rounds: 3, cap: 2,
        reason: "convergence stopped (stop_captain_rescope: material_scope_drift)",
        unresolved_blockers: [], evidence_paths: [], source: "stop",
      }],
    });
    const stopLockGate = evaluateDispatchGate(repo, env, { kind: "render", role: "red-team", base: "main" });
    expect(stopLockGate?.allowed).toBe(false);
    expect(stopLockGate?.reason).toContain("stop_retroactive_unlock_forbidden");

    // 5. Dirty working tree must refuse
    writeCleanR3();
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 999;\n");
    const dirtyGate = evaluateDispatchGate(repo, env, { kind: "render", role: "red-team", base: "main" });
    expect(dirtyGate?.allowed).toBe(false);
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 5;\n");

    // 6. Same HEAD or identical tree in evaluateConvergence must stay fail-closed
    const sameHead = evaluateConvergence(mkConvergenceInput([
      { round_number: 1, pr_ref: "example/repo#42", evaluated_head_sha: c3!.head, evaluated_tree_sha: c3!.tree, evaluated_at_utc: t1, scope_drift_detected: false, findings: [] },
      {
        round_number: 2, pr_ref: "example/repo#42", evaluated_head_sha: c3!.head, evaluated_tree_sha: c3!.tree, evaluated_at_utc: t2, scope_drift_detected: false,
        findings: [{
          finding_id: "f-same", root_cause_id: "rc-same", severity: "medium", classification: "substantive_blocker", status: "open",
          is_regression: false,
          evidence: { revision_sha: c3!.head, reproducer_type: "failing_regression_test", reproducer_ref: "test/app.test.ts:1", verification_receipt: "bun test failed" },
        }],
      },
    ], c3!.head, c3!.tree));
    expect(sameHead.allow_continue).toBe(false);
    expect(sameHead.decision).toBe("stop_captain_rescope");

    const sameTree = evaluateConvergence(mkConvergenceInput([
      { round_number: 1, pr_ref: "example/repo#42", evaluated_head_sha: c3!.head, evaluated_tree_sha: c3!.tree, evaluated_at_utc: t1, scope_drift_detected: false, findings: [] },
      {
        round_number: 2, pr_ref: "example/repo#42", evaluated_head_sha: c4!.head, evaluated_tree_sha: c3!.tree, evaluated_at_utc: t2, scope_drift_detected: false,
        findings: [{
          finding_id: "f-empty", root_cause_id: "rc-empty", severity: "medium", classification: "substantive_blocker", status: "open",
          is_regression: false,
          evidence: { revision_sha: c4!.head, reproducer_type: "failing_regression_test", reproducer_ref: "test/app.test.ts:1", verification_receipt: "bun test failed" },
        }],
      },
    ], c4!.head, c3!.tree));
    expect(sameTree.allow_continue).toBe(false);
    expect(sameTree.decision).toBe("stop_captain_rescope");

    // 7. Critical defect, serious regression, and scope drift still stop even when prevOpen === 0 on new HEAD
    const critStop = evaluateConvergence(mkConvergenceInput([
      { round_number: 1, pr_ref: "example/repo#42", evaluated_head_sha: c3!.head, evaluated_tree_sha: c3!.tree, evaluated_at_utc: t1, scope_drift_detected: false, findings: [] },
      {
        round_number: 2, pr_ref: "example/repo#42", evaluated_head_sha: c4!.head, evaluated_tree_sha: c4!.tree, evaluated_at_utc: t2, scope_drift_detected: false,
        findings: [{
          finding_id: "f-crit", root_cause_id: "rc-crit", severity: "critical", classification: "substantive_blocker", status: "open",
          is_regression: false,
          evidence: { revision_sha: c4!.head, reproducer_type: "failing_regression_test", reproducer_ref: "test/app.test.ts:2", verification_receipt: "bun test failed" },
        }],
      },
    ], c4!.head, c4!.tree));
    expect(critStop.allow_continue).toBe(false);
    expect(critStop.decision).toBe("stop_critical_defect");

    const regStop = evaluateConvergence(mkConvergenceInput([
      { round_number: 1, pr_ref: "example/repo#42", evaluated_head_sha: c3!.head, evaluated_tree_sha: c3!.tree, evaluated_at_utc: t1, scope_drift_detected: false, findings: [] },
      {
        round_number: 2, pr_ref: "example/repo#42", evaluated_head_sha: c4!.head, evaluated_tree_sha: c4!.tree, evaluated_at_utc: t2, scope_drift_detected: false,
        findings: [{
          finding_id: "f-reg", root_cause_id: "rc-reg", severity: "high", classification: "substantive_blocker", status: "open",
          is_regression: true,
          evidence: { revision_sha: c4!.head, reproducer_type: "failing_regression_test", reproducer_ref: "test/app.test.ts:3", verification_receipt: "bun test failed" },
        }],
      },
    ], c4!.head, c4!.tree));
    expect(regStop.allow_continue).toBe(false);
    expect(regStop.decision).toBe("stop_severe_regression");

    const driftStop = evaluateConvergence(mkConvergenceInput([
      { round_number: 1, pr_ref: "example/repo#42", evaluated_head_sha: c3!.head, evaluated_tree_sha: c3!.tree, evaluated_at_utc: t1, scope_drift_detected: false, findings: [] },
      {
        round_number: 2, pr_ref: "example/repo#42", evaluated_head_sha: c4!.head, evaluated_tree_sha: c4!.tree, evaluated_at_utc: t2, scope_drift_detected: true,
        findings: [{
          finding_id: "f-drift", root_cause_id: "rc-drift", severity: "medium", classification: "substantive_blocker", status: "open",
          is_regression: false,
          evidence: { revision_sha: c4!.head, reproducer_type: "failing_regression_test", reproducer_ref: "test/app.test.ts:4", verification_receipt: "bun test failed" },
        }],
      },
    ], c4!.head, c4!.tree));
    expect(driftStop.allow_continue).toBe(false);
    expect(driftStop.decision).toBe("stop_captain_rescope");
    expect(driftStop.stop_reasons).toEqual(["material_scope_drift"]);
  });
});
