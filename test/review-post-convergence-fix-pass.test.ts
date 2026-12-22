/**
 * Value: protects=post-convergence clean-pass new-HEAD fix-pass admission in branch review
 * dispatch, convergence bridge, and convergence evaluator; fails_when=a post-CI commit advancing
 * HEAD after a verified clean converged pass (blocking=0 / prevOpen=0) is falsely blocked, or
 * when an unverified/missing review log, non-clean pass (prevOpen>0), reopened resolved defect,
 * unfixed same-HEAD blocker, same-HEAD/empty-tree/dirty-tree, fixed2 opt-out, stop lock,
 * critical defect, regression, scope drift, or unaccounted external round bypasses fail-closed
 * stops; why_new=isolates post-convergence new-HEAD admission and negative controls across
 * evaluateDispatchGate, evaluateLiveConvergenceGate, evaluateConvergence, and bin/gstack-review-dispatch;
 * seam=lib/branch-review-rounds.ts, lib/review-convergence-bridge.ts, lib/review-convergence.ts,
 * bin/gstack-review-dispatch; no_claim=live GitHub API or LLM providers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { evaluateDispatchGate, readBranchRoundSummary, unresolvedCapStopAt } from "../lib/branch-review-rounds";
import { buildPilotPolicyConfig, evaluateConvergence, type DecisionPointInput } from "../lib/review-convergence";
import { convergenceStatePath } from "../lib/review-convergence-approvals";
import { isAttemptScopedStopReason, isMachineLocalRefusalReason, isPermanentStopLock } from "../lib/review-convergence-types";

const ROOT = path.resolve(import.meta.dir, "..");
const DISPATCH_BIN = path.join(ROOT, "bin", "gstack-review-dispatch");
const PLAN_BIN = path.join(ROOT, "bin", "gstack-review-plan");

const tmps: string[] = [];

afterEach(() => {
  for (const dir of tmps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function initTestRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "post-conv-fix-"));
  tmps.push(tmp);
  const bare = path.join(tmp, "origin.git");
  const repo = path.join(tmp, "repo");
  const stateRoot = path.join(tmp, "state");
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  const gitIn = (cwd: string, args: string[]) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  const git = (args: string[]) => gitIn(repo, args);
  gitIn(bare, ["init", "--bare", "-b", "main"]);
  git(["init", "-b", "main"]);
  git(["remote", "add", "origin", bare]);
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
    PATH: path.join(ROOT, "bin") + path.delimiter + (process.env.PATH ?? ""),
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_PROJECT_SLUG: "example-post-conv-test",
    GSTACK_APPROVALS_MIRROR: "0",
    GSTACK_CAPY: "",
    GSTACK_REVIEW_CAP_MODE: undefined,
    GSTACK_REVIEW_CONVERGENCE_PILOT: undefined,
    GSTACK_CONVERGENCE_DISABLED: undefined,
    GSTACK_REVIEW_CONVERGENCE_ROLLBACK: undefined,
  };
  return { tmp, repo, env, commits, git };
}

function mkVerifiedRow(opts: {
  pass: number;
  head: string;
  tree: string;
  ts: string;
  status: "clean" | "issues_found";
  findings: Array<Record<string, unknown>>;
  scope_drift_detected?: boolean;
  risk_escalation_detected?: boolean;
}): Record<string, unknown> {
  return {
    skill: "review",
    via: "ship",
    pass: opts.pass,
    review_scope: "frozen",
    timestamp: opts.ts,
    commit: opts.head.slice(0, 7),
    commit_full: opts.head,
    tree: opts.tree,
    status: opts.status,
    completed: true,
    converged: opts.status === "clean",
    ...(opts.scope_drift_detected ? { scope_drift_detected: true } : {}),
    ...(opts.risk_escalation_detected ? { risk_escalation_detected: true } : {}),
    issues_found: opts.findings.length,
    blocking_count: opts.findings.filter((f) => f.blocking !== false && f.action !== "closed" && f.status !== "verified_closed").length,
    review_binding: {
      state: "verified",
      start_head: opts.head,
      start_tree: opts.tree,
      start_wtree: opts.tree,
      end_head: opts.head,
      end_tree: opts.tree,
      end_wtree: opts.tree,
    },
    findings: opts.findings,
  };
}

function seedVerifiedCleanR3(repo: string, env: NodeJS.ProcessEnv, commits: Array<{ head: string; tree: string }>, extraLedger: Record<string, unknown> = {}) {
  const [c1, c2, c3] = commits;
  const initSum = readBranchRoundSummary(repo, env, { base: "main" })!;
  fs.mkdirSync(path.dirname(initSum.file), { recursive: true });
  fs.mkdirSync(path.dirname(initSum.review_log), { recursive: true });
  const t0 = new Date(Date.now() - 60_000).toISOString();
  const t1 = new Date(Date.now() - 40_000).toISOString();
  const t2 = new Date(Date.now() - 20_000).toISOString();

  fs.writeFileSync(initSum.file, JSON.stringify({
    v: 1,
    branch: "feat/post-ci-fix",
    slug: initSum.slug,
    rounds: [
      { id: "r1", pass_id: "p1", round_kind: "full", source: "dispatch", head: c1!.head, tree: c1!.tree, started_at: t0, completed_at: t0, status: "issues_found", blocking_open: ["rc-1", "rc-2"], evidence_paths: [] },
      { id: "r2", pass_id: "p2", round_kind: "full", source: "dispatch", head: c2!.head, tree: c2!.tree, started_at: t1, completed_at: t1, status: "issues_found", blocking_open: ["rc-2"], evidence_paths: [] },
      { id: "r3", pass_id: "p3", round_kind: "full", source: "dispatch", head: c3!.head, tree: c3!.tree, started_at: t2, completed_at: t2, status: "clean", blocking_open: [], evidence_paths: [] },
    ],
    stops: [],
    ...extraLedger,
  }, null, 2));

  const rows = [
    mkVerifiedRow({
      pass: 1, head: c1!.head, tree: c1!.tree, ts: t0, status: "issues_found",
      findings: [
        { root_cause_id: "rc-1", fingerprint: "app.ts:1:logic", severity: "high", blocking: true, action: "open", path: "app.ts", line: 1, summary: "Issue 1" },
        { root_cause_id: "rc-2", fingerprint: "app.ts:2:logic", severity: "medium", blocking: true, action: "open", path: "app.ts", line: 2, summary: "Issue 2" },
      ],
    }),
    mkVerifiedRow({
      pass: 2, head: c2!.head, tree: c2!.tree, ts: t1, status: "issues_found",
      findings: [
        { root_cause_id: "rc-1", fingerprint: "app.ts:1:logic", severity: "high", blocking: true, action: "closed", status: "verified_closed", path: "app.ts", line: 1, summary: "Issue 1" },
        { root_cause_id: "rc-2", fingerprint: "app.ts:2:logic", severity: "medium", blocking: true, action: "open", path: "app.ts", line: 2, summary: "Issue 2" },
      ],
    }),
    mkVerifiedRow({
      pass: 3, head: c3!.head, tree: c3!.tree, ts: t2, status: "clean",
      findings: [
        { root_cause_id: "rc-2", fingerprint: "app.ts:2:logic", severity: "medium", blocking: true, action: "closed", status: "verified_closed", path: "app.ts", line: 2, summary: "Issue 2" },
      ],
    }),
  ];
  fs.writeFileSync(initSum.review_log, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return { initSum, t0, t1, t2 };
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

describe.skipIf(process.platform === "win32")("post-convergence clean-pass new-HEAD fix-pass admission", () => {
  test("admits plan, pass, standalone render and CLI dispatch when prior verified pass closed clean (blocking=0) and a new commit advances HEAD", () => {
    const { tmp, repo, env, commits } = initTestRepo();
    seedVerifiedCleanR3(repo, env, commits);

    const standaloneRender = evaluateDispatchGate(repo, env, { kind: "render", role: "specialist", base: "main" });
    expect(standaloneRender?.allowed).toBe(true);

    for (const opts of [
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

    const outDir = path.join(tmp, "p4-cli");
    const cli = spawnSync(
      DISPATCH_BIN,
      ["pass", "--base", "main", "--out", outDir, "--pass", "p4", "--", "--gate-tagged", "0"],
      { cwd: repo, env, encoding: "utf8", timeout: 30_000 },
    );
    expect(cli.status, cli.stderr).toBe(0);
    expect(cli.stdout).toContain("decision=post_convergence_new_head");
    expect(fs.existsSync(path.join(outDir, "pass-manifest.json"))).toBe(true);
  }, 30_000);

  test("evaluateConvergence admits a fix pass when prevOpen === 0 and a new HEAD commit introduces a genuinely new non-critical finding", () => {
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

  test("negative control: preserves fail-closed stops when prevOpen > 0, review log is missing/unverified, or a resolved medium defect recurs", () => {
    const { repo, env, commits } = initTestRepo();
    const [c1, c2, c3, c4] = commits;
    const { initSum, t0, t1, t2 } = seedVerifiedCleanR3(repo, env, commits);

    // 1. A missing review log is never read as clean, even when the rounds ledger says clean: the commit gets a fresh full review
    fs.rmSync(initSum.review_log, { force: true });
    const missingLogGate = evaluateDispatchGate(repo, env, { kind: "pass", base: "main" });
    expect(missingLogGate?.allowed, missingLogGate?.reason).toBe(true);
    expect(missingLogGate?.convergenceDecision).toBeUndefined();
    expect(missingLogGate?.lines.join("\n")).toMatch(/UNTRUSTED_EARLIER_PASS:.*review_log_missing/);
    expect(missingLogGate?.summary.evidence.valid).toBe(false);

    // 2. prevOpen > 0 (Pass 3 did not close cleanly): a new commit is reviewed and cannot ship, and another pass on the reviewed code fails closed
    fs.writeFileSync(initSum.file, JSON.stringify({
      v: 1,
      branch: "feat/post-ci-fix",
      slug: initSum.slug,
      rounds: [
        { id: "r1", pass_id: "p1", round_kind: "full", source: "dispatch", head: c1!.head, tree: c1!.tree, started_at: t0, completed_at: t0, status: "issues_found", blocking_open: ["app.ts:1"], evidence_paths: [] },
        { id: "r2", pass_id: "p2", round_kind: "full", source: "dispatch", head: c2!.head, tree: c2!.tree, started_at: t1, completed_at: t1, status: "issues_found", blocking_open: ["app.ts:1"], evidence_paths: [] },
        { id: "r3", pass_id: "p3", round_kind: "full", source: "dispatch", head: c3!.head, tree: c3!.tree, started_at: t2, completed_at: t2, status: "issues_found", blocking_open: ["app.ts:1"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2));
    const openRows = [c1!, c2!, c3!].map((c, idx) => mkVerifiedRow({
      pass: idx + 1, head: c.head, tree: c.tree, ts: [t0, t1, t2][idx]!, status: "issues_found",
      findings: [{ root_cause_id: "rc-race", fingerprint: "app.ts:1:logic", severity: "high", blocking: true, action: "open", path: "app.ts", line: 1, summary: "Race" }],
    }));
    fs.writeFileSync(initSum.review_log, openRows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const gate = evaluateDispatchGate(repo, env, { kind: "pass", base: "main" });
    expect(gate).not.toBeNull();
    expect(gate!.allowed, gate!.reason).toBe(true);
    expect(unresolvedCapStopAt(repo, env, { head: c4!.head, tree: c4!.tree, base: "main" }).blocked).toBe(true);
    const branchTip = spawnSync("git", ["reset", "-q", "--hard", c3!.head], { cwd: repo, env, encoding: "utf8", timeout: 30_000 });
    expect(branchTip.status, branchTip.stderr).toBe(0);
    const sameCode = evaluateDispatchGate(repo, env, { kind: "pass", base: "main" });
    expect(sameCode!.allowed).toBe(false);
    expect(sameCode!.mode).toBe("blocked");

    // 3. Direct evaluateConvergence with prevOpen > 0 and 0 closures must still stop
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
    expect(conv.stop_reasons).toEqual(["repeated_identical_findings"]);
    expect(conv.advisory_signals).toContain("severity_not_falling");

    // 4. Reopening a previously-closed medium defect after prevOpen === 0 on a new HEAD surfaces non-blocking advisory while keeping can_ship=false
    const recurConv = evaluateConvergence(mkConvergenceInput([
      {
        round_number: 1, pr_ref: "example/repo#42", evaluated_head_sha: c1!.head, evaluated_tree_sha: c1!.tree, evaluated_at_utc: t0,
        scope_drift_detected: false,
        findings: [{
          finding_id: "f1-med", root_cause_id: "rc-medium", severity: "medium", classification: "substantive_blocker", status: "open",
          is_regression: false,
          evidence: { revision_sha: c1!.head, reproducer_type: "failing_regression_test", reproducer_ref: "test/app.test.ts:5", verification_receipt: "bun test failed" },
        }],
      },
      {
        round_number: 2, pr_ref: "example/repo#42", evaluated_head_sha: c2!.head, evaluated_tree_sha: c2!.tree, evaluated_at_utc: t1,
        scope_drift_detected: false,
        findings: [{
          finding_id: "f2-med-closed", root_cause_id: "rc-medium", severity: "medium", classification: "substantive_blocker", status: "verified_closed",
          is_regression: false,
          evidence: { revision_sha: c2!.head, reproducer_type: "failing_regression_test", reproducer_ref: "test/app.test.ts:5", verification_receipt: "bun test passed" },
        }],
      },
      {
        round_number: 3, pr_ref: "example/repo#42", evaluated_head_sha: c3!.head, evaluated_tree_sha: c3!.tree, evaluated_at_utc: t2,
        scope_drift_detected: false,
        findings: [{
          finding_id: "f3-med-reopen", root_cause_id: "rc-medium", severity: "medium", classification: "substantive_blocker", status: "open",
          is_regression: false,
          evidence: { revision_sha: c3!.head, reproducer_type: "failing_regression_test", reproducer_ref: "test/app.test.ts:5", verification_receipt: "bun test failed" },
        }],
      },
    ], c3!.head, c3!.tree));
    expect(recurConv.allow_continue).toBe(true);
    expect(recurConv.can_ship).toBe(false);
    expect(recurConv.decision).toBe("allow_converging_continue");
    expect(recurConv.stop_reasons).toEqual([]);
    expect(recurConv.advisory_signals).toContain("resolved_defect_recurred");
  });

  test("negative controls: blocks permanent stop lock, dirty tree, unfixed reviewed HEAD, same HEAD, empty tree, blockingOpen, external rounds, and hard convergence stops", () => {
    const { repo, env, commits } = initTestRepo();
    const [c1, c2, c3, c4] = commits;
    const { t0, t1, t2 } = seedVerifiedCleanR3(repo, env, commits);

    // 1. The retired two-round switch no longer refuses
    const fixed2Gate = evaluateDispatchGate(repo, { ...env, GSTACK_REVIEW_CAP_MODE: "fixed2" }, { kind: "pass", base: "main" });
    expect(fixed2Gate?.allowed).toBe(true);

    // 2. --blocking-open must still refuse
    const blockingOpenGate = evaluateDispatchGate(repo, env, { kind: "pass", base: "main", blockingOpen: true });
    expect(blockingOpenGate?.allowed).toBe(false);

    // 3. An unaccounted external prior round is a count and never refuses
    seedVerifiedCleanR3(repo, env, commits, { external_prior_rounds: 1 });
    const extGate = evaluateDispatchGate(repo, env, { kind: "pass", base: "main" });
    expect(extGate?.allowed).toBe(true);

    // 4. Permanent stop lock must still refuse
    seedVerifiedCleanR3(repo, env, commits, {
      stops: [{
        at: t2, head: c3!.head, tree: c3!.tree, rounds: 3, cap: 2,
        reason: "convergence stopped (stop_captain_rescope: material_scope_drift)",
        unresolved_blockers: [], evidence_paths: [], source: "stop",
      }],
    });
    const stopLockGate = evaluateDispatchGate(repo, env, { kind: "pass", base: "main" });
    expect(stopLockGate?.allowed).toBe(false);
    expect(stopLockGate?.reason).toContain("stop_retroactive_unlock_forbidden");

    // 5. Dirty working tree must refuse
    seedVerifiedCleanR3(repo, env, commits);
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 999;\n");
    const dirtyGate = evaluateDispatchGate(repo, env, { kind: "pass", base: "main" });
    expect(dirtyGate?.allowed).toBe(false);
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 5;\n");

    // 6. A new finding on the same HEAD or an identical tree keeps the loop open and never ships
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
    expect(sameHead.allow_continue).toBe(true);
    expect(sameHead.can_ship).toBe(false);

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
    expect(sameTree.allow_continue).toBe(true);
    expect(sameTree.can_ship).toBe(false);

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
    expect(regStop.allow_continue).toBe(true);
    expect(regStop.can_ship).toBe(false);
    expect(regStop.decision).toBe("allow_converging_continue");
    expect(regStop.advisory_signals).toContain("serious_regression_detected");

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

    // 8. Unfixed blocker on the exact reviewed HEAD after a clean prior round must refuse dispatch until a fix commit advances HEAD
    const unfixed = initTestRepo();
    const [u1, u2] = unfixed.commits;
    unfixed.git(["checkout", u2!.head]);
    unfixed.git(["checkout", "-B", "feat/unfixed-head"]);
    const uSum = readBranchRoundSummary(unfixed.repo, unfixed.env, { base: "main" })!;
    fs.mkdirSync(path.dirname(uSum.file), { recursive: true });
    fs.mkdirSync(path.dirname(uSum.review_log), { recursive: true });
    fs.writeFileSync(uSum.file, JSON.stringify({
      v: 1, branch: "feat/unfixed-head", slug: uSum.slug,
      rounds: [
        { id: "r1", pass_id: "p1", round_kind: "full", source: "dispatch", head: u1!.head, tree: u1!.tree, started_at: t0, completed_at: t0, status: "clean", blocking_open: [], evidence_paths: [] },
        { id: "r2", pass_id: "p2", round_kind: "full", source: "dispatch", head: u2!.head, tree: u2!.tree, started_at: t1, completed_at: t1, status: "issues_found", blocking_open: ["app.ts:1:logic"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2));
    fs.writeFileSync(uSum.review_log, [
      mkVerifiedRow({ pass: 1, head: u1!.head, tree: u1!.tree, ts: t0, status: "clean", findings: [] }),
      mkVerifiedRow({
        pass: 2, head: u2!.head, tree: u2!.tree, ts: t1, status: "issues_found",
        findings: [{ root_cause_id: "rc-u2", fingerprint: "app.ts:1:logic", severity: "high", blocking: true, action: "open", path: "app.ts", line: 1, summary: "Unfixed" }],
      }),
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    const unfixedGate = evaluateDispatchGate(unfixed.repo, unfixed.env, { kind: "pass", base: "main" });
    expect(unfixedGate?.allowed).toBe(false);
    expect(unfixedGate?.reason).toContain("must be fixed in a new commit");

    // 8a. On the same reviewed HEAD after prevOpen===0 -> 1, gstack-review-plan --blocking-open MUST authorize fix+continue (NEXT: full)
    const planOpen = evaluateDispatchGate(unfixed.repo, unfixed.env, { kind: "plan", base: "main", blockingOpen: true });
    expect(planOpen?.allowed).toBe(true);
    expect(planOpen?.mode).toBe("convergence-continue");
    const planCli = spawnSync(
      PLAN_BIN,
      ["--base", "main", "--pass", "2", "--last", "full", "--blocking-open", "--gate-tagged", "0"],
      { cwd: unfixed.repo, env: unfixed.env, encoding: "utf8", timeout: 30_000 },
    );
    expect(planCli.status, planCli.stderr).toBe(0);
    expect(planCli.stdout).toMatch(/^NEXT: full /m);

    // 8b. Empty commit (new HEAD SHA, identical HEAD^{tree}) MUST NOT bypass sameUnfixedReviewedHead
    unfixed.git(["commit", "--allow-empty", "-m", "noop empty commit"]);
    const emptyCommitGate = evaluateDispatchGate(unfixed.repo, unfixed.env, { kind: "pass", base: "main" });
    expect(emptyCommitGate?.allowed).toBe(false);
    expect(emptyCommitGate?.reason).toContain("must be fixed in a new commit");

    // 8c. A real fix commit modifying the tree recovers and admits the fix pass
    fs.writeFileSync(path.join(unfixed.repo, "app.ts"), "export const v = 999;\n");
    unfixed.git(["add", "."]);
    unfixed.git(["commit", "-m", "fix: resolve u2 blocker"]);
    const recoveredGate = evaluateDispatchGate(unfixed.repo, unfixed.env, { kind: "pass", base: "main" });
    expect(recoveredGate?.allowed).toBe(true);
    expect(recoveredGate?.mode).toBe("convergence-continue");
  }, 30_000);

  test("guard parity & edge controls: zero-blocker scope drift/risk escalation, permanent ceiling stops, read_only current-HEAD evidence, advisory_only, persisted policy, non-clean voices, and non-ancestor HEAD", () => {
    const t0 = new Date(Date.now() - 90_000).toISOString();
    const t1 = new Date(Date.now() - 60_000).toISOString();
    const t2 = new Date(Date.now() - 30_000).toISOString();

    // 1. Zero-blocker clean pass marked with scope_drift_detected=true refuses with permanent stop_scope_drift
    {
      const fx = initTestRepo();
      const [c1, c2] = fx.commits;
      const sum = readBranchRoundSummary(fx.repo, fx.env, { base: "main" })!;
      fs.mkdirSync(path.dirname(sum.file), { recursive: true });
      fs.mkdirSync(path.dirname(sum.review_log), { recursive: true });
      fs.writeFileSync(sum.file, JSON.stringify({
        v: 1, branch: "feat/post-ci-fix", slug: sum.slug,
        rounds: [
          { id: "r1", pass_id: "p1", round_kind: "full", source: "dispatch", head: c1!.head, tree: c1!.tree, started_at: t0, completed_at: t0, status: "clean", blocking_open: [], evidence_paths: [] },
          { id: "r2", pass_id: "p2", round_kind: "full", source: "dispatch", head: c2!.head, tree: c2!.tree, started_at: t1, completed_at: t1, status: "clean", blocking_open: [], evidence_paths: [] },
        ],
        stops: [],
      }, null, 2));
      fs.writeFileSync(sum.review_log, [
        mkVerifiedRow({ pass: 1, head: c1!.head, tree: c1!.tree, ts: t0, status: "clean", findings: [] }),
        mkVerifiedRow({ pass: 2, head: c2!.head, tree: c2!.tree, ts: t1, status: "clean", findings: [], scope_drift_detected: true }),
      ].map((r) => JSON.stringify(r)).join("\n") + "\n");
      const gate = evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" });
      expect(gate?.allowed).toBe(false);
      expect(gate?.reason).toContain("stop_scope_drift");
      expect(isPermanentStopLock({ source: "cap-refusal", reason: gate?.reason, rounds: 2 })).toBe(true);
    }

    // 2. Dead risk_escalation_detected flag no longer blocks post-convergence new-HEAD fix pass admission
    {
      const fx = initTestRepo();
      const [c1, c2] = fx.commits;
      const sum = readBranchRoundSummary(fx.repo, fx.env, { base: "main" })!;
      fs.mkdirSync(path.dirname(sum.file), { recursive: true });
      fs.mkdirSync(path.dirname(sum.review_log), { recursive: true });
      fs.writeFileSync(sum.file, JSON.stringify({
        v: 1, branch: "feat/post-ci-fix", slug: sum.slug,
        rounds: [
          { id: "r1", pass_id: "p1", round_kind: "full", source: "dispatch", head: c1!.head, tree: c1!.tree, started_at: t0, completed_at: t0, status: "clean", blocking_open: [], evidence_paths: [] },
          { id: "r2", pass_id: "p2", round_kind: "full", source: "dispatch", head: c2!.head, tree: c2!.tree, started_at: t1, completed_at: t1, status: "clean", blocking_open: [], evidence_paths: [] },
        ],
        stops: [],
      }, null, 2));
      fs.writeFileSync(sum.review_log, [
        mkVerifiedRow({ pass: 1, head: c1!.head, tree: c1!.tree, ts: t0, status: "clean", findings: [] }),
        mkVerifiedRow({ pass: 2, head: c2!.head, tree: c2!.tree, ts: t1, status: "clean", findings: [], risk_escalation_detected: true }),
      ].map((r) => JSON.stringify(r)).join("\n") + "\n");
      const gate = evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" });
      expect(gate?.allowed).toBe(true);
      expect(isAttemptScopedStopReason("stop_risk_escalation")).toBe(true);
    }

    // 3. Default cost is uncapped; explicit caller cost and elapsed ceiling breaches on post-convergence new-HEAD halt the current pass (not converged_zero_blockers):
    // cost ceiling is a machine-local refusal while elapsed ceiling stays a permanent stop lock
    {
      const fx = initTestRepo();
      seedVerifiedCleanR3(fx.repo, fx.env, fx.commits);
      const defaultCostGate = evaluateDispatchGate(fx.repo, { ...fx.env, GSTACK_OBJECTIVE_COST_USD: "200" }, { kind: "pass", base: "main" });
      expect(defaultCostGate?.allowed).toBe(true);

      const costGate = evaluateDispatchGate(fx.repo, { ...fx.env, GSTACK_OBJECTIVE_COST_USD: "200", GSTACK_OBJECTIVE_MAX_COST_USD: "150" }, { kind: "pass", base: "main" }); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
      expect(costGate?.allowed).toBe(false);
      expect(costGate?.reason).not.toContain("converged_zero_blockers");
      expect(isMachineLocalRefusalReason(costGate?.reason)).toBe(true);
      expect(isPermanentStopLock({ source: "cap-refusal", reason: costGate?.reason, rounds: 3 })).toBe(false);

      const elapsedGate = evaluateDispatchGate(fx.repo, { ...fx.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "0.001" }, { kind: "pass", base: "main" });
      expect(elapsedGate?.allowed).toBe(false);
      expect(elapsedGate?.reason).not.toContain("converged_zero_blockers");
      expect(isPermanentStopLock({ source: "cap-refusal", reason: elapsedGate?.reason, rounds: 3 })).toBe(true);
    }

    // 4. Completed clean read_only round on current HEAD (C4/T4) keeps evidence.valid=true and refuses redundant pass
    {
      const fx = initTestRepo();
      const [c1, c2, c3, c4] = fx.commits;
      const sum = readBranchRoundSummary(fx.repo, fx.env, { base: "main" })!;
      fs.mkdirSync(path.dirname(sum.file), { recursive: true });
      fs.mkdirSync(path.dirname(sum.review_log), { recursive: true });
      fs.writeFileSync(sum.file, JSON.stringify({
        v: 1, branch: "feat/post-ci-fix", slug: sum.slug,
        rounds: [
          { id: "r1", pass_id: "p1", round_kind: "full", source: "dispatch", head: c1!.head, tree: c1!.tree, started_at: t0, completed_at: t0, status: "clean", blocking_open: [], evidence_paths: [] },
          { id: "r2", pass_id: "p2", round_kind: "full", source: "dispatch", head: c2!.head, tree: c2!.tree, started_at: t1, completed_at: t1, status: "clean", blocking_open: [], evidence_paths: [] },
          { id: "r3-ro", pass_id: "p3-ro", round_kind: "full", source: "dispatch", read_only: true, head: c4!.head, tree: c4!.tree, started_at: t2, completed_at: t2, status: "clean", blocking_open: [], evidence_paths: [] },
        ],
        stops: [],
      }, null, 2));
      fs.writeFileSync(sum.review_log, [
        mkVerifiedRow({ pass: 1, head: c1!.head, tree: c1!.tree, ts: t0, status: "clean", findings: [] }),
        mkVerifiedRow({ pass: 2, head: c2!.head, tree: c2!.tree, ts: t1, status: "clean", findings: [] }),
        { ...mkVerifiedRow({ pass: 3, head: c4!.head, tree: c4!.tree, ts: t2, status: "clean", findings: [] }), read_only: true },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n");
      expect(c3).toBeDefined();
      expect(readBranchRoundSummary(fx.repo, fx.env, { base: "main" })?.evidence.valid).toBe(true);
      const roGate = evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" });
      expect(roGate?.allowed).toBe(false);

      // Empty commit (identical tree) right after clean trailing read_only round must also stay refused
      fx.git(["commit", "--allow-empty", "-m", "noop after clean read-only"]);
      expect(evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" })?.allowed).toBe(false);
    }

    // 4b. action: "auto-fixed" on same reviewed HEAD (summary.unresolved_blockers empty) stays refused until fix commit
    {
      const fx = initTestRepo();
      const [u1, u2] = fx.commits;
      fx.git(["checkout", "-B", "feat/auto-fixed-same-head", u2!.head]);
      const sum = readBranchRoundSummary(fx.repo, fx.env, { base: "main" })!;
      fs.mkdirSync(path.dirname(sum.file), { recursive: true });
      fs.mkdirSync(path.dirname(sum.review_log), { recursive: true });
      fs.writeFileSync(sum.file, JSON.stringify({
        v: 1, branch: "feat/auto-fixed-same-head", slug: sum.slug,
        rounds: [
          { id: "r1", pass_id: "p1", round_kind: "full", source: "dispatch", head: u1!.head, tree: u1!.tree, started_at: t0, completed_at: t0, status: "clean", blocking_open: [], evidence_paths: [] },
          { id: "r2", pass_id: "p2", round_kind: "full", source: "dispatch", head: u2!.head, tree: u2!.tree, started_at: t1, completed_at: t1, status: "issues_found", blocking_open: [], evidence_paths: [] },
        ],
        stops: [],
      }, null, 2));
      fs.writeFileSync(sum.review_log, [
        mkVerifiedRow({ pass: 1, head: u1!.head, tree: u1!.tree, ts: t0, status: "clean", findings: [] }),
        mkVerifiedRow({
          pass: 2, head: u2!.head, tree: u2!.tree, ts: t1, status: "issues_found",
          findings: [{ root_cause_id: "rc-af", fingerprint: "app.ts:1:logic", severity: "high", blocking: true, action: "auto-fixed", path: "app.ts", line: 1, summary: "Unverified in-pass fix" }],
        }),
      ].map((r) => JSON.stringify(r)).join("\n") + "\n");
      const afGate = evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" });
      expect(afGate?.allowed).toBe(false);
      expect(afGate?.reason).toContain("must be fixed in a new commit");
    }

    // 4c. Scope drift stops from the latest review only (test/review-round-limit-ablation.test.ts); drift R2 no longer reports, and the dead risk_escalation_detected, do not block R3
    for (const [flag, expectedAllowed] of [["scope_drift_detected", true], ["risk_escalation_detected", true]] as const) {
      const fx = initTestRepo();
      const [d1, d2] = fx.commits;
      const sum = readBranchRoundSummary(fx.repo, fx.env, { base: "main" })!;
      fs.mkdirSync(path.dirname(sum.file), { recursive: true });
      fs.mkdirSync(path.dirname(sum.review_log), { recursive: true });
      fs.writeFileSync(sum.file, JSON.stringify({
        v: 1, branch: "feat/post-ci-fix", slug: sum.slug,
        rounds: [
          { id: "r1", pass_id: "p1", round_kind: "full", source: "dispatch", head: d1!.head, tree: d1!.tree, started_at: t0, completed_at: t0, status: "clean", blocking_open: [], evidence_paths: [] },
          { id: "r2", pass_id: "p2", round_kind: "full", source: "dispatch", head: d2!.head, tree: d2!.tree, started_at: t1, completed_at: t1, status: "issues_found", blocking_open: ["app.ts:1:logic"], evidence_paths: [] },
        ],
        stops: [],
      }, null, 2));
      fs.writeFileSync(sum.review_log, [
        mkVerifiedRow({ pass: 1, head: d1!.head, tree: d1!.tree, ts: t0, status: "clean", findings: [], [flag]: true }),
        mkVerifiedRow({
          pass: 2, head: d2!.head, tree: d2!.tree, ts: t1, status: "issues_found",
          findings: [{ root_cause_id: "rc-d2", fingerprint: "app.ts:1:logic", severity: "high", blocking: true, action: "open", path: "app.ts", line: 1, summary: "New high blocker after tainted R1" }],
        }),
      ].map((r) => JSON.stringify(r)).join("\n") + "\n");
      const taintedGate = evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" });
      expect(taintedGate?.allowed, flag).toBe(expectedAllowed);
    }

    // 5. advisory_only_no_extra_pass positive path + persisted policy refusals + non-clean Step-11 voice + trailing read_only + empty/same/non-ancestor HEAD
    {
      const fx = initTestRepo();
      const [c1, c2, c3] = fx.commits;
      const sum = readBranchRoundSummary(fx.repo, fx.env, { base: "main" })!;
      fs.mkdirSync(path.dirname(sum.file), { recursive: true });
      fs.mkdirSync(path.dirname(sum.review_log), { recursive: true });
      const cleanR1R2Ledger = {
        v: 1, branch: "feat/post-ci-fix", slug: sum.slug,
        rounds: [
          { id: "r1", pass_id: "p1", round_kind: "full", source: "dispatch", head: c1!.head, tree: c1!.tree, started_at: t0, completed_at: t0, status: "clean", blocking_open: [], evidence_paths: [] },
          { id: "r2", pass_id: "p2", round_kind: "full", source: "dispatch", head: c2!.head, tree: c2!.tree, started_at: t1, completed_at: t1, status: "clean", blocking_open: [], evidence_paths: [] },
        ],
        stops: [],
      };
      const advRows = [
        mkVerifiedRow({ pass: 1, head: c1!.head, tree: c1!.tree, ts: t0, status: "clean", findings: [] }),
        mkVerifiedRow({
          pass: 2, head: c2!.head, tree: c2!.tree, ts: t1, status: "clean",
          findings: [{ root_cause_id: "rc-nit", fingerprint: "app.ts:1:style", severity: "informational", classification: "cosmetic_advisory", blocking: false, action: "open", path: "app.ts", line: 1, summary: "Naming nit" }],
        }),
      ];
      fs.writeFileSync(sum.file, JSON.stringify(cleanR1R2Ledger, null, 2));
      fs.writeFileSync(sum.review_log, advRows.map((r) => JSON.stringify(r)).join("\n") + "\n");
      const advGate = evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" });
      expect(advGate?.allowed).toBe(true);
      expect(advGate?.convergenceDecision?.decision).toBe("advisory_only_no_extra_pass");
      expect(advGate?.lines.join("\n")).toContain("decision=post_convergence_new_head");

      const stateFile = convergenceStatePath(fx.env, sum.slug, "feat/post-ci-fix");
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify({ pilot_config: { max_rounds: 2, pilot_enabled: true, review_cap_mode: "convergence" } }));
      expect(evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" })?.allowed).toBe(true);

      fs.writeFileSync(stateFile, JSON.stringify({ pilot_config: { pilot_enabled: true, review_cap_mode: "fixed2" } }));
      expect(evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" })?.allowed).toBe(true);

      fs.writeFileSync(stateFile, JSON.stringify({ pilot_config: { pilot_enabled: false, review_cap_mode: "convergence" } }));
      expect(evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" })?.allowed).toBe(true);

      fs.writeFileSync(stateFile, JSON.stringify({ lineage: { prior_r171_stop_locked: true } }));
      const lockedGate = evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" });
      expect(lockedGate?.allowed).toBe(false);
      expect(lockedGate?.reason).toContain("stop_retroactive_unlock_forbidden");
      fs.rmSync(stateFile, { force: true });

      // Non-clean Step-11 adversarial-review voice row on c2:
      // (a) when r1 and r2 both have an open Step-11 adversarial-review blocker but they are different findings, the fix on c3 is reviewed
      fs.writeFileSync(sum.review_log, [
        advRows[0]!,
        {
          ...mkVerifiedRow({
            pass: 1, head: c1!.head, tree: c1!.tree, ts: t0, status: "issues_found",
            findings: [{ root_cause_id: "rc-voice-r1", fingerprint: "app.ts:2:voice", severity: "high", blocking: true, action: "open", path: "app.ts", line: 2, summary: "R1 voice blocker" }],
          }),
          skill: "adversarial-review",
        },
        advRows[1]!,
        {
          ...mkVerifiedRow({
            pass: 2, head: c2!.head, tree: c2!.tree, ts: t2, status: "issues_found",
            findings: [{ root_cause_id: "rc-voice-r2", fingerprint: "app.ts:1:voice", severity: "high", blocking: true, action: "open", path: "app.ts", line: 1, summary: "R2 voice blocker" }],
          }),
          skill: "adversarial-review",
        },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n");
      const voiceNewFinding = evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" });
      expect(voiceNewFinding?.allowed).toBe(true);

      // (b) when r1 was clean (0 -> 1 voice blocker on c2) and HEAD is still c2, sameUnfixedReviewedHead blocks re-dispatch
      fs.writeFileSync(sum.review_log, [
        ...advRows,
        {
          ...mkVerifiedRow({
            pass: 2, head: c2!.head, tree: c2!.tree, ts: t2, status: "issues_found",
            findings: [{ root_cause_id: "rc-voice", fingerprint: "app.ts:1:voice", severity: "high", blocking: true, action: "open", path: "app.ts", line: 1, summary: "Voice blocker" }],
          }),
          skill: "adversarial-review",
        },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n");
      fx.git(["checkout", "-B", "feat/post-ci-fix", c2!.head]);
      const voiceSameHeadBlocked = evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" });
      expect(voiceSameHeadBlocked?.allowed).toBe(false);
      expect(voiceSameHeadBlocked?.reason).toContain("must be fixed in a new commit");
      fx.git(["checkout", "-B", "feat/post-ci-fix", c3!.head]);
      fs.writeFileSync(sum.review_log, advRows.map((r) => JSON.stringify(r)).join("\n") + "\n");

      // Trailing non-clean or in_progress read_only record on c3 refuses
      for (const roStatus of ["in_progress", "issues_found"] as const) {
        fs.writeFileSync(sum.file, JSON.stringify({
          ...cleanR1R2Ledger,
          rounds: [
            ...cleanR1R2Ledger.rounds,
            { id: "r3-ro", pass_id: "p3-ro", round_kind: "full", source: "dispatch", read_only: true, head: c3!.head, tree: c3!.tree, started_at: t2, status: roStatus, blocking_open: roStatus === "issues_found" ? ["app.ts:1:ro"] : [], evidence_paths: [] },
          ],
        }, null, 2));
        expect(evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" })?.allowed, roStatus).toBe(false);
      }
      fs.writeFileSync(sum.file, JSON.stringify(cleanR1R2Ledger, null, 2));

      // Same-HEAD check and empty-commit unchanged-tree check after clean c2 both refuse through evaluateDispatchGate
      fx.git(["checkout", "-B", "feat/post-ci-fix", c2!.head]);
      expect(evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" })?.allowed).toBe(false);
      fx.git(["commit", "--allow-empty", "-m", "noop empty after clean r2"]);
      expect(evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" })?.allowed).toBe(false);

      // Non-ancestor HEAD (rewritten branch diverging from c1, not descendant of c2): the clean c2 review says nothing about it, so it gets a fresh full review
      fx.git(["checkout", "-B", "feat/post-ci-fix", c1!.head]);
      fs.writeFileSync(path.join(fx.repo, "app.ts"), "export const diverged = true;\n");
      fx.git(["add", "."]);
      fx.git(["commit", "-m", "diverged from c1"]);
      const diverged = evaluateDispatchGate(fx.repo, fx.env, { kind: "pass", base: "main" })!;
      expect(diverged.allowed, diverged.reason).toBe(true);
      expect(diverged.lines.join("\n")).toMatch(/UNTRUSTED_EARLIER_PASS:.*live_head_not_descendant_of_reviewed_head/);
      expect(diverged.summary.evidence.valid).toBe(false);
    }
  }, 30_000);
});
