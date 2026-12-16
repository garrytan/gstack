/**
 * Unified local/hosted/bridge/shadow stop permanence policy parity, FUTURE_CLOCK_SKEW_MS
 * alignment, D1 explicit human stop preservation, and T1-T12 behavioral matrix
 * (Garry #282364 / #282366 / EARN-282359).
 *
 * Value: protects=single narrow permanence policy across local, hosted, bridge, and shadow
 * predicates (4 RC14-D2 categories stay attempt-scoped, 7 real permanent controls and D1
 * explicit human stops stay permanently locked locally and hosted, 0-5s clock skew aligned,
 * append-only stop/review history preserved across corrected retries); fails_when=any D2
 * attempt-scoped stop bricks a corrected next revision H2, any unresolved D2 negative control
 * fails to stop H2, benign <=5s skew trips anti-hindsight, D1 explicit human stops fail to
 * lock locally or get downgraded by reversible --reason, or prior stop/review history is lost;
 * why_new=verifies the T1-T12 cross-surface stop-permanence parity matrix end to end;
 * seam=lib/review-convergence-types.ts, lib/review-convergence.ts,
 * lib/review-convergence-bridge.ts, lib/review-convergence-shadow.ts,
 * lib/branch-review-rounds.ts, bin/gstack-ship-receipt; no_claim=live GitHub API or LLM spend.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bunIsolationArgs } from "../lib/bun-isolation";
import { slugFromEnvironment } from "../lib/bin-context";
import * as branchRounds from "../lib/branch-review-rounds";
import * as branchStarts from "../lib/branch-review-starts";
import { buildPilotPolicyConfig, evaluateConvergence } from "../lib/review-convergence";
import {
  checkActiveConvergenceGuard,
  evaluateLiveConvergenceGate,
  hasAuthoritativePriorStopLock,
} from "../lib/review-convergence-bridge";
import { deriveAuthoritativeConvergenceInput } from "../lib/review-convergence-log";
import { convergenceStatePath, hasPriorLockedStop } from "../lib/review-convergence-shadow";
import {
  CONVERGENCE_ROLLBACK_ENV,
  CONVERGENCE_SCHEMA_VERSION_V2,
  CONVERGENCE_TOGGLE_ENV,
  FUTURE_CLOCK_SKEW_MS,
  isPermanentConvergenceStop,
  isPermanentReceiptStop,
  isPermanentStopLock,
  type DecisionPointInput,
  type Finding,
  type ShadowBranchLedger,
  type ShadowBranchStop,
} from "../lib/review-convergence-types";
import { receiptRuns } from "../lib/ship-receipt";
import { gitArgvIn } from "./helpers/scratch-repo";

const ROOT = path.resolve(import.meta.dir, "..");
const RECEIPT_BIN = path.join(ROOT, "bin", "gstack-ship-receipt");
const APPROVALS_BIN = path.join(ROOT, "bin", "gstack-approvals");

const tmps: string[] = [];

afterEach(() => {
  for (const d of tmps.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

interface FindingSpec {
  root_cause_id: string;
  severity: "critical" | "high" | "medium" | "low";
  blocking: boolean;
  action: "open" | "closed";
  status?: "open" | "verified_closed";
  path: string;
  line: number;
  evidence: { reproducer_type: string; reference: string; revision_sha: string };
}

interface ParityRepo {
  root: string;
  repoDir: string;
  stateRoot: string;
  branch: string;
  slug: string;
  env: Record<string, string>;
  head: () => string;
  tree: () => string;
  commitFile: (relPath: string, content: string, msg: string) => { head: string; tree: string };
  reviewLogPath: () => string;
  ledgerPath: () => string;
  appendReviewRow: (row: Record<string, unknown>) => void;
  writeRoundsLedger: (rounds: branchRounds.BranchReviewRound[], stops?: branchRounds.BranchRoundStop[]) => void;
  readLedger: () => branchRounds.BranchRoundLedger;
  readSummary: (prBody?: string) => branchRounds.BranchRoundSummary;
}

function makeParityRepo(branch: string): ParityRepo {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-stop-parity-"));
  tmps.push(root);
  const repoDir = path.join(root, "repo");
  const stateRoot = path.join(root, "state");
  const homeDir = path.join(root, "home");
  const gitConfig = path.join(root, "gitconfig");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(
    gitConfig,
    "[user]\n\tname = Test Author\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n",
  );
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_HOME: stateRoot,
    GSTACK_STATE_DIR: stateRoot,
    HOME: homeDir,
    GSTACK_APPROVALS_MIRROR: "0",
    GSTACK_CAPY: "",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: gitConfig,
  };
  delete env[CONVERGENCE_TOGGLE_ENV];
  delete env[CONVERGENCE_ROLLBACK_ENV];
  delete env.GSTACK_CONVERGENCE_DISABLED;
  delete env.GSTACK_REVIEW_CAP_MODE;
  delete env.GSTACK_OBJECTIVE_COST_USD;
  delete env.GSTACK_OBJECTIVE_LIST_COST_USD;
  delete env.GSTACK_OBJECTIVE_CHARGED_COST_USD;
  delete env.GSTACK_APPROVALS_DIR;

  const git = (...args: string[]): string => {
    const r = gitArgvIn(repoDir, args, 30_000, env);
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return String(r.stdout ?? "").trim();
  };
  git("init", "-b", "main");
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 0;\n");
  fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "parity-demo", version: "1.0.0" }) + "\n");
  git("add", ".");
  git("commit", "-m", "init main");
  git("checkout", "-b", branch);
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n");
  git("add", ".");
  git("commit", "-m", "r1 commit");

  slugFromEnvironment(stateRoot, repoDir, { scope: "repository" });
  const initSummary = branchRounds.readBranchRoundSummary(repoDir, env, { base: "main" })!;
  const slug = initSummary.slug;
  const head = () => git("rev-parse", "HEAD");
  const tree = () => git("rev-parse", "HEAD^{tree}");
  const commitFile = (relPath: string, fileContent: string, msg: string) => {
    const abs = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, fileContent);
    git("add", relPath);
    git("commit", "-m", msg);
    return { head: head(), tree: tree() };
  };
  const reviewLogPath = () => initSummary.review_log;
  const ledgerPath = () => initSummary.file;
  const appendReviewRow = (row: Record<string, unknown>) => {
    fs.mkdirSync(path.dirname(reviewLogPath()), { recursive: true });
    fs.appendFileSync(reviewLogPath(), JSON.stringify(row) + "\n");
  };
  const writeRoundsLedger = (rounds: branchRounds.BranchReviewRound[], stops: branchRounds.BranchRoundStop[] = []) => {
    fs.mkdirSync(path.dirname(ledgerPath()), { recursive: true });
    const ledger: branchRounds.BranchRoundLedger = {
      v: 1,
      branch,
      slug,
      updated_at: new Date().toISOString(),
      rounds,
      stops,
    };
    fs.writeFileSync(ledgerPath(), JSON.stringify(ledger, null, 2) + "\n");
  };
  const readLedger = () => JSON.parse(fs.readFileSync(ledgerPath(), "utf8")) as branchRounds.BranchRoundLedger;
  const readSummary = (prBody?: string) => branchRounds.readBranchRoundSummary(repoDir, env, { base: "main", prBody })!;

  return { root, repoDir, stateRoot, branch, slug, env, head, tree, commitFile, reviewLogPath, ledgerPath, appendReviewRow, writeRoundsLedger, readLedger, readSummary };
}

function makeFindings(count: number, prefix: string, sha: string, severity: "high" | "medium" | "low" = "high"): FindingSpec[] {
  return Array.from({ length: count }, (_, i) => ({
    root_cause_id: `${prefix}-rc-${i + 1}`,
    severity,
    blocking: true,
    action: "open",
    path: "app.ts",
    line: i + 1,
    evidence: { reproducer_type: "test_case", reference: `test/${prefix}-${i + 1}.test.ts`, revision_sha: sha },
  }));
}

function mkVerifiedRow(opts: {
  pass: number;
  head: string;
  tree: string;
  ts: string;
  findings: FindingSpec[];
  status?: "issues_found" | "clean";
  riskEscalation?: boolean;
}) {
  const openCount = opts.findings.filter((f) => f.action === "open").length;
  return {
    skill: "review",
    via: "ship",
    pass: opts.pass,
    review_scope: "frozen",
    commit_full: opts.head,
    tree: opts.tree,
    status: opts.status ?? (openCount > 0 ? "issues_found" : "clean"),
    completed: true,
    converged: openCount === 0,
    issues_found: openCount,
    critical: 0,
    findings_open: openCount,
    timestamp: opts.ts,
    review_binding: { state: "verified", started_at: opts.ts, start_wtree: opts.tree, end_wtree: opts.tree },
    ...(opts.riskEscalation ? { risk_escalation_detected: true } : {}),
    findings: opts.findings,
  };
}

function mkPrStopBody(opts: { head: string; tree: string; run: string; reason: string; passes?: number; blocking?: number }): string {
  return [
    "## Summary",
    "",
    "Test PR body.",
    "",
    "```gstack-receipt-runs",
    JSON.stringify({
      head: opts.head,
      tree: opts.tree,
      run: opts.run,
      at: new Date().toISOString(),
      mark: "stop",
      reason: opts.reason,
      review_loop: { passes: opts.passes ?? 2, blocking_found: opts.blocking ?? 1, deferred: 0, rounds: opts.passes ?? 2 },
    }),
    "```",
  ].join("\n");
}

function seedConvergingTwoRounds(
  branch: string,
  opts: { r2RiskEscalation?: boolean; r2TsOffsetMs?: number; nowMs?: number } = {},
) {
  const nowMs = opts.nowMs ?? Date.now();
  const fx = makeParityRepo(branch);
  const h1 = fx.head();
  const t1 = fx.tree();
  const ts1 = new Date(nowMs - 120_000).toISOString();
  const r1Findings = makeFindings(6, "conv", h1, "high");
  fx.appendReviewRow(mkVerifiedRow({ pass: 1, head: h1, tree: t1, ts: ts1, findings: r1Findings }));

  const c2 = fx.commitFile("app.ts", "export const v = 2;\n", "r2 converging fix");
  const ts2 = new Date(opts.r2TsOffsetMs !== undefined ? nowMs + opts.r2TsOffsetMs : nowMs - 60_000).toISOString();
  const r2Findings: FindingSpec[] = [
    ...r1Findings.slice(0, 4).map((f) => ({
      ...f,
      action: "closed" as const,
      status: "verified_closed" as const,
      evidence: { ...f.evidence, revision_sha: c2.head },
    })),
    ...r1Findings.slice(4).map((f) => ({
      ...f,
      severity: "medium" as const,
      evidence: { ...f.evidence, revision_sha: c2.head },
    })),
  ];
  fx.appendReviewRow(mkVerifiedRow({ pass: 2, head: c2.head, tree: c2.tree, ts: ts2, findings: r2Findings, riskEscalation: opts.r2RiskEscalation }));
  fx.writeRoundsLedger([
    { id: "r1", round_kind: "full", source: "dispatch", head: h1, tree: t1, wtree: t1, started_at: ts1, completed_at: ts1, status: "issues_found", blocking_open: r1Findings.map((f) => f.root_cause_id), evidence_paths: [] },
    { id: "r2", round_kind: "full", source: "dispatch", head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: ts2, completed_at: ts2, status: "issues_found", blocking_open: r1Findings.slice(4).map((f) => f.root_cause_id), evidence_paths: [] },
  ]);
  return { fx, h1, t1, h2: c2.head, t2: c2.tree, r1Findings, r2Findings, ts1, ts2, nowMs };
}

function mkPureFinding(id: string, rc: string, severity: Finding["severity"], status: Finding["status"], sha: string): Finding {
  return {
    finding_id: id,
    root_cause_id: rc,
    classification: "substantive_blocker",
    severity,
    status,
    is_regression: false,
    evidence: { revision_sha: sha, reproducer_type: "failing_regression_test", reproducer_ref: `test/${rc}.test.ts`, verification_receipt: "bun test" },
  };
}

describe("Garry #282366 / EARN-282359: unified stop permanence policy, clock-skew alignment, D1 parity & T1-T12 matrix", () => {
  test("T1 (risk_corrected_retry): R2 stops on concrete hazard; R3 on H2 resolves hazard and succeeds cleanly (local & hosted)", () => {
    const s = seedConvergingTwoRounds("feat/t1-risk-retry", { r2RiskEscalation: true });
    const gH1 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: s.fx.readSummary(), ledger: s.fx.readLedger(), nowMs: s.nowMs });
    expect(gH1.allowed).toBe(false);
    expect(gH1.decision?.decision).toBe("stop_risk_escalation");

    const refusalReason = `PR_ROUND_CAP: branch=${s.fx.branch} rounds=2/2 (${gH1.reason})`;
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: refusalReason });
    const prBody = mkPrStopBody({ head: s.h2, tree: s.t2, run: "t1-stop", reason: refusalReason });

    // Commit H2 (next revision) and complete R3 resolving the hazard while converging 2 -> 1 low blocker
    const c3 = s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 resolve hazard");
    const ts3 = new Date(s.nowMs - 10_000).toISOString();
    const r3Findings: FindingSpec[] = [
      { ...s.r1Findings[4]!, action: "closed", status: "verified_closed", severity: "medium", evidence: { ...s.r1Findings[4]!.evidence, revision_sha: c3.head } },
      { ...s.r1Findings[5]!, severity: "low", evidence: { ...s.r1Findings[5]!.evidence, revision_sha: c3.head } },
    ];
    s.fx.appendReviewRow(mkVerifiedRow({ pass: 3, head: c3.head, tree: c3.tree, ts: ts3, findings: r3Findings, riskEscalation: false }));
    const led = s.fx.readLedger();
    led.rounds.push({ id: "r3", round_kind: "full", source: "dispatch", head: c3.head, tree: c3.tree, wtree: c3.tree, started_at: ts3, completed_at: ts3, status: "issues_found", blocking_open: [s.r1Findings[5]!.root_cause_id], evidence_paths: [] });
    fs.writeFileSync(s.fx.ledgerPath(), JSON.stringify(led, null, 2) + "\n");

    const localGate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, { kind: "pass", nextStep: "full", base: "main" });
    expect(localGate?.allowed, localGate?.reason).toBe(true);
    expect(localGate?.mode).toBe("convergence-continue");
    expect(localGate?.convergenceRound).toBe(4);
    expect(localGate?.convergenceDecision?.decision).toBe("allow_converging_continue");

    const hostedGate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, { kind: "pass", nextStep: "full", base: "main", prBody });
    expect(hostedGate?.allowed, hostedGate?.reason).toBe(true);
    expect(hostedGate?.mode).toBe("convergence-continue");
    expect(hostedGate?.convergenceRound).toBe(4);
  }, 30_000);

  test("T2 (risk_negative_control): persisting concrete hazard on H2 still stops with stop_risk_escalation without permanent lock", () => {
    const s = seedConvergingTwoRounds("feat/t2-risk-neg", { r2RiskEscalation: true });
    const gH1 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: s.fx.readSummary(), ledger: s.fx.readLedger(), nowMs: s.nowMs });
    expect(gH1.decision?.decision).toBe("stop_risk_escalation");
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: `PR_ROUND_CAP: (${gH1.reason})` });

    const c3 = s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 hazard persists");
    const ts3 = new Date(s.nowMs - 10_000).toISOString();
    const r3Findings: FindingSpec[] = [
      { ...s.r1Findings[4]!, action: "closed", status: "verified_closed", severity: "medium", evidence: { ...s.r1Findings[4]!.evidence, revision_sha: c3.head } },
      { ...s.r1Findings[5]!, severity: "low", evidence: { ...s.r1Findings[5]!.evidence, revision_sha: c3.head } },
    ];
    s.fx.appendReviewRow(mkVerifiedRow({ pass: 3, head: c3.head, tree: c3.tree, ts: ts3, findings: r3Findings, riskEscalation: true }));
    const led = s.fx.readLedger();
    led.rounds.push({ id: "r3", round_kind: "full", source: "dispatch", head: c3.head, tree: c3.tree, wtree: c3.tree, started_at: ts3, completed_at: ts3, status: "issues_found", blocking_open: [s.r1Findings[5]!.root_cause_id], evidence_paths: [] });
    fs.writeFileSync(s.fx.ledgerPath(), JSON.stringify(led, null, 2) + "\n");

    const sum = s.fx.readSummary();
    expect(hasAuthoritativePriorStopLock(led, sum.stops)).toBe(false);
    const gH2 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: sum, ledger: led, nowMs: s.nowMs });
    expect(gH2.allowed).toBe(false);
    expect(gH2.decision?.decision).toBe("stop_risk_escalation");
    expect(gH2.stopReasons).toContain("risk_escalation_detected");
  }, 30_000);

  test("T3 (lineage_corrected_retry): R2 stops on lineage error; repairing metadata preserving cumulative totals lets H2 succeed (local & hosted)", () => {
    const s = seedConvergingTwoRounds("feat/t3-lineage-retry");
    const stateFile = convergenceStatePath(s.fx.env, s.fx.slug, s.fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const predStopped = new Date(s.nowMs - 300_000).toISOString();
    const pred = {
      pr_ref: "garrytan/gstack#5000",
      head_sha: "1".repeat(40),
      rounds_used: 1,
      elapsed_wall_seconds: 300,
      review_cost_usd: 4,
      implementation_cost_usd: 6,
      disposition: "implementation_rejected",
      preserved_reproducers: ["test/pred-1.test.ts"],
      stopped_at_utc: predStopped,
    };
    // Broken lineage: claimed_cumulative_rounds reset to 1 and supersedes_ref omitted
    fs.writeFileSync(stateFile, JSON.stringify({
      lineage: {
        objective_id: "obj-t3",
        owner_captain: "GSTA-36",
        objective_started_at_utc: new Date(s.nowMs - 600_000).toISOString(),
        predecessor_attempts: [pred],
        supersedes_ref: null,
        material_redesign_declared: false,
        inherited_reproducers: [],
        claimed_cumulative_rounds: 1,
      },
    }) + "\n");

    const gH1 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: s.fx.readSummary(), ledger: s.fx.readLedger(), nowMs: s.nowMs });
    expect(gH1.allowed).toBe(false);
    expect(gH1.decision?.decision).toBe("stop_lineage_violation");
    const refusalReason = `PR_ROUND_CAP: branch=${s.fx.branch} rounds=2/2 (${gH1.reason})`;
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: refusalReason });
    const prBody = mkPrStopBody({ head: s.h2, tree: s.t2, run: "t3-stop", reason: refusalReason });

    // Commit H2 and repair lineage metadata preserving cumulative totals (1 pred + 2 current = 3 rounds, $10+ cost)
    s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 lineage repaired");
    fs.writeFileSync(stateFile, JSON.stringify({
      lineage: {
        objective_id: "obj-t3",
        owner_captain: "GSTA-36",
        objective_started_at_utc: new Date(s.nowMs - 600_000).toISOString(),
        predecessor_attempts: [pred],
        supersedes_ref: "garrytan/gstack#5000",
        material_redesign_declared: true,
        material_redesign_rationale: "Rebuilt stop policy module cleanly",
        architectural_delta_summary: "Unified permanence helper",
        inherited_reproducers: ["test/pred-1.test.ts"],
        claimed_cumulative_rounds: 3,
      },
    }) + "\n");

    const localGate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, { kind: "pass", nextStep: "full", base: "main" });
    expect(localGate?.allowed, localGate?.reason).toBe(true);
    expect(localGate?.mode).toBe("convergence-continue");
    expect(localGate?.convergenceRound).toBe(3);
    expect(localGate?.convergenceDecision?.objective_totals.objective_total_rounds).toBe(3);
    expect(localGate?.convergenceDecision?.objective_totals.objective_total_cost_usd).toBeGreaterThanOrEqual(10);

    const hostedGate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, { kind: "pass", nextStep: "full", base: "main", prBody });
    expect(hostedGate?.allowed, hostedGate?.reason).toBe(true);
    expect(hostedGate?.mode).toBe("convergence-continue");
  }, 30_000);

  test("T4 (lineage_negative_control): unrepaired reset or missing supersedes_ref on H2 still stops with stop_lineage_violation", () => {
    const s = seedConvergingTwoRounds("feat/t4-lineage-neg");
    const stateFile = convergenceStatePath(s.fx.env, s.fx.slug, s.fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({
      lineage: {
        objective_id: "obj-t4",
        owner_captain: "GSTA-36",
        objective_started_at_utc: new Date(s.nowMs - 600_000).toISOString(),
        predecessor_attempts: [{
          pr_ref: "garrytan/gstack#5001", head_sha: "2".repeat(40), rounds_used: 1, elapsed_wall_seconds: 120,
          review_cost_usd: 2, implementation_cost_usd: 2, disposition: "implementation_rejected",
          preserved_reproducers: ["test/p4.test.ts"], stopped_at_utc: new Date(s.nowMs - 300_000).toISOString(),
        }],
        supersedes_ref: null,
        claimed_cumulative_rounds: 1,
      },
    }) + "\n");

    const gH1 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: s.fx.readSummary(), ledger: s.fx.readLedger(), nowMs: s.nowMs });
    expect(gH1.decision?.decision).toBe("stop_lineage_violation");
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: `PR_ROUND_CAP: (${gH1.reason})` });

    // Commit H2 WITHOUT repairing lineage
    s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 unrepaired lineage");
    const led = s.fx.readLedger();
    const sum = s.fx.readSummary();
    expect(hasAuthoritativePriorStopLock(led, sum.stops)).toBe(false);
    const gH2 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: sum, ledger: led, nowMs: s.nowMs });
    expect(gH2.allowed).toBe(false);
    expect(gH2.decision?.decision).toBe("stop_lineage_violation");
    expect(gH2.stopReasons).toContain("counter_reset_detected");
    expect(gH2.stopReasons).toContain("missing_supersedes_lineage");
  }, 30_000);

  test("T5 (anti_hindsight_corrected_retry): benign <=5s skew passes; real future timestamp rejects then valid recompute on H2 succeeds (local & hosted)", () => {
    // 5a: Benign +3.5s and exact +5.0s clock skew pass cleanly without false stop_anti_hindsight_violation
    for (const skewMs of [3_500, FUTURE_CLOCK_SKEW_MS]) {
      const sk = seedConvergingTwoRounds(`feat/t5-skew-${skewMs}`, { r2TsOffsetMs: skewMs });
      const gSkew = evaluateLiveConvergenceGate(sk.fx.repoDir, sk.fx.env, { summary: sk.fx.readSummary(), ledger: sk.fx.readLedger(), nowMs: sk.nowMs });
      expect(gSkew.allowed, `skew=${skewMs}ms reason=${gSkew.reason}`).toBe(true);
      expect(gSkew.decision?.decision).toBe("allow_converging_continue");
    }

    // 5b: Real future predecessor timestamp (>5s) stops with stop_anti_hindsight_violation (temporarily_blocked); repairing lets H2 succeed
    const s = seedConvergingTwoRounds("feat/t5-hindsight-retry");
    const stateFile = convergenceStatePath(s.fx.env, s.fx.slug, s.fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({
      lineage: {
        objective_id: "obj-t5",
        owner_captain: "GSTA-36",
        objective_started_at_utc: new Date(s.nowMs - 600_000).toISOString(),
        predecessor_attempts: [{
          pr_ref: "garrytan/gstack#5002", head_sha: "3".repeat(40), rounds_used: 1, elapsed_wall_seconds: 60,
          review_cost_usd: 1, implementation_cost_usd: 1, disposition: "temporarily_blocked",
          preserved_reproducers: [], stopped_at_utc: new Date(s.nowMs + 60_000).toISOString(),
        }],
        supersedes_ref: "garrytan/gstack#5002",
        material_redesign_declared: true,
        material_redesign_rationale: "Clock repaired",
        architectural_delta_summary: "Valid timestamps",
        inherited_reproducers: [],
      },
    }) + "\n");

    const gH1 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: s.fx.readSummary(), ledger: s.fx.readLedger(), nowMs: s.nowMs });
    expect(gH1.allowed).toBe(false);
    expect(gH1.decision?.decision).toBe("stop_anti_hindsight_violation");
    expect(gH1.decision?.r171_recommended_disposition).toBe("temporarily_blocked");

    const refusalReason = `PR_ROUND_CAP: branch=${s.fx.branch} rounds=2/2 (${gH1.reason})`;
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: refusalReason });
    const prBody = mkPrStopBody({ head: s.h2, tree: s.t2, run: "t5-stop", reason: refusalReason });

    // Commit H2 and recompute with valid pre-decision timestamp
    s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 valid timestamps");
    fs.writeFileSync(stateFile, JSON.stringify({
      lineage: {
        objective_id: "obj-t5",
        owner_captain: "GSTA-36",
        objective_started_at_utc: new Date(s.nowMs - 600_000).toISOString(),
        predecessor_attempts: [{
          pr_ref: "garrytan/gstack#5002", head_sha: "3".repeat(40), rounds_used: 1, elapsed_wall_seconds: 60,
          review_cost_usd: 1, implementation_cost_usd: 1, disposition: "temporarily_blocked",
          preserved_reproducers: [], stopped_at_utc: new Date(s.nowMs - 180_000).toISOString(),
        }],
        supersedes_ref: "garrytan/gstack#5002",
        material_redesign_declared: true,
        material_redesign_rationale: "Clock repaired",
        architectural_delta_summary: "Valid timestamps",
        inherited_reproducers: [],
      },
    }) + "\n");

    const localGate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, { kind: "pass", nextStep: "full", base: "main" });
    expect(localGate?.allowed, localGate?.reason).toBe(true);
    expect(localGate?.mode).toBe("convergence-continue");
    expect(localGate?.convergenceRound).toBe(3);

    const hostedGate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, { kind: "pass", nextStep: "full", base: "main", prBody });
    expect(hostedGate?.allowed, hostedGate?.reason).toBe(true);
    expect(hostedGate?.mode).toBe("convergence-continue");
  }, 30_000);

  test("T6 (anti_hindsight_negative_control): >5s future timestamp or forbidden hindsight key on H2 still fails closed as temporarily_blocked", () => {
    // 6a: >5s future review-log timestamp rejected as future_round_timestamp
    const skBad = seedConvergingTwoRounds("feat/t6-skew-over", { r2TsOffsetMs: FUTURE_CLOCK_SKEW_MS + 1_000 });
    const derivedBad = deriveAuthoritativeConvergenceInput(skBad.fx.repoDir, skBad.fx.env, {
      summary: skBad.fx.readSummary(), ledger: skBad.fx.readLedger(), persistedState: null, priorStopLocked: false, nowMs: skBad.nowMs,
    });
    expect(derivedBad.ok).toBe(false);
    expect(derivedBad.reason).toBe("future_round_timestamp");

    // 6b: Persisting future predecessor timestamp on H2 (after prior D2 stop) still fails closed without permanent lock
    const s = seedConvergingTwoRounds("feat/t6-hindsight-neg");
    const stateFile = convergenceStatePath(s.fx.env, s.fx.slug, s.fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({
      lineage: {
        objective_id: "obj-t6",
        owner_captain: "GSTA-36",
        objective_started_at_utc: new Date(s.nowMs - 600_000).toISOString(),
        predecessor_attempts: [{
          pr_ref: "garrytan/gstack#5003", head_sha: "4".repeat(40), rounds_used: 1, elapsed_wall_seconds: 60,
          review_cost_usd: 1, implementation_cost_usd: 1, disposition: "temporarily_blocked",
          preserved_reproducers: [], stopped_at_utc: new Date(s.nowMs + 30_000).toISOString(),
        }],
        supersedes_ref: "garrytan/gstack#5003",
        material_redesign_declared: true,
        material_redesign_rationale: "Still future",
        architectural_delta_summary: "Still future",
        inherited_reproducers: [],
      },
    }) + "\n");
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: "PR_ROUND_CAP: (convergence stopped (stop_anti_hindsight_violation: anti_hindsight_violation))" });
    s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 still future");

    const led = s.fx.readLedger();
    const sum = s.fx.readSummary();
    expect(hasAuthoritativePriorStopLock(led, sum.stops)).toBe(false);
    const gH2 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: sum, ledger: led, nowMs: s.nowMs });
    expect(gH2.allowed).toBe(false);
    expect(gH2.decision?.decision).toBe("stop_anti_hindsight_violation");
    expect(gH2.decision?.r171_recommended_disposition).toBe("temporarily_blocked");

    // 6c: Forbidden hindsight key fails closed directly with temporarily_blocked
    const hA = "a".repeat(40);
    const hB = "b".repeat(40);
    const tainted = {
      schema_version: CONVERGENCE_SCHEMA_VERSION_V2,
      decision_timestamp_utc: "2026-12-16T12:00:00.000Z",
      current_head_sha: hB,
      current_tree_sha: null,
      lineage: {
        objective_id: "obj-t6-key", owner_captain: "GSTA-36", objective_started_at_utc: "2026-12-16T11:00:00.000Z",
        current_pr_ref: "garrytan/gstack#1", current_pr_elapsed_wall_seconds: 300, current_pr_review_cost_usd: 5,
        current_pr_implementation_cost_usd: 5, predecessor_attempts: [], supersedes_ref: null,
        material_redesign_declared: false, inherited_reproducers: [], prior_r171_stop_locked: false,
      },
      rounds: [
        { round_number: 1, pr_ref: "garrytan/gstack#1", evaluated_head_sha: hA, evaluated_at_utc: "2026-12-16T11:20:00.000Z", scope_drift_detected: false, findings: [mkPureFinding("f1", "rc1", "high", "open", hA), mkPureFinding("f2", "rc2", "high", "open", hA)] },
        { round_number: 2, pr_ref: "garrytan/gstack#1", evaluated_head_sha: hB, evaluated_at_utc: "2026-12-16T11:40:00.000Z", scope_drift_detected: false, findings: [mkPureFinding("f1c", "rc1", "high", "verified_closed", hB), mkPureFinding("f2o", "rc2", "medium", "open", hB)] },
      ],
      ship_gates: { mandatory_reviews_complete: false, exact_final_code_verified: false, required_ci_green: false, hard_holds_clear: false, native_decisions_clear: false },
      pilot_config: buildPilotPolicyConfig({ pilot_enabled: true }, {}),
      hidden_outcome: "merged",
    } as unknown as DecisionPointInput;
    const keyRes = evaluateConvergence(tainted);
    expect(keyRes.decision).toBe("stop_anti_hindsight_violation");
    expect(keyRes.r171_recommended_disposition).toBe("temporarily_blocked");
  }, 30_000);

  test("T7 (max_rounds_corrected_retry): default v2 passes R5+; lifting or raising explicit finite max_rounds lets H2 succeed (local & hosted)", () => {
    // 7a: Default v2 (max_rounds: null) continues past R5 -> R6 with zero hard_stop_after_r4
    const shas = ["1", "2", "3", "4", "5"].map((c) => c.repeat(40));
    const r5Input: DecisionPointInput = {
      schema_version: CONVERGENCE_SCHEMA_VERSION_V2,
      decision_timestamp_utc: "2026-12-16T12:00:00.000Z",
      current_head_sha: shas[4]!,
      current_tree_sha: null,
      lineage: {
        objective_id: "obj-t7-r5", owner_captain: "GSTA-36", objective_started_at_utc: "2026-12-16T10:00:00.000Z",
        current_pr_ref: "garrytan/gstack#7", current_pr_elapsed_wall_seconds: 1200, current_pr_review_cost_usd: 15,
        current_pr_implementation_cost_usd: 15, predecessor_attempts: [], supersedes_ref: null,
        material_redesign_declared: false, inherited_reproducers: [], prior_r171_stop_locked: false,
      },
      rounds: [
        { round_number: 1, pr_ref: "garrytan/gstack#7", evaluated_head_sha: shas[0]!, evaluated_at_utc: "2026-12-16T10:10:00.000Z", scope_drift_detected: false, findings: [1, 2, 3, 4, 5].map((i) => mkPureFinding(`r1-${i}`, `rc-${i}`, "high", "open", shas[0]!)) },
        { round_number: 2, pr_ref: "garrytan/gstack#7", evaluated_head_sha: shas[1]!, evaluated_at_utc: "2026-12-16T10:20:00.000Z", scope_drift_detected: false, findings: [mkPureFinding("r2-1", "rc-1", "high", "verified_closed", shas[1]!), ...[2, 3, 4, 5].map((i) => mkPureFinding(`r2-${i}`, `rc-${i}`, "high", "open", shas[1]!))] },
        { round_number: 3, pr_ref: "garrytan/gstack#7", evaluated_head_sha: shas[2]!, evaluated_at_utc: "2026-12-16T10:30:00.000Z", scope_drift_detected: false, findings: [mkPureFinding("r3-2", "rc-2", "high", "verified_closed", shas[2]!), ...[3, 4, 5].map((i) => mkPureFinding(`r3-${i}`, `rc-${i}`, "medium", "open", shas[2]!))] },
        { round_number: 4, pr_ref: "garrytan/gstack#7", evaluated_head_sha: shas[3]!, evaluated_at_utc: "2026-12-16T10:40:00.000Z", scope_drift_detected: false, findings: [mkPureFinding("r4-3", "rc-3", "medium", "verified_closed", shas[3]!), ...[4, 5].map((i) => mkPureFinding(`r4-${i}`, `rc-${i}`, "medium", "open", shas[3]!))] },
        { round_number: 5, pr_ref: "garrytan/gstack#7", evaluated_head_sha: shas[4]!, evaluated_at_utc: "2026-12-16T10:50:00.000Z", scope_drift_detected: false, findings: [mkPureFinding("r5-4", "rc-4", "medium", "verified_closed", shas[4]!), mkPureFinding("r5-5", "rc-5", "low", "open", shas[4]!)] },
      ],
      ship_gates: { mandatory_reviews_complete: false, exact_final_code_verified: false, required_ci_green: false, hard_holds_clear: false, native_decisions_clear: false },
      pilot_config: buildPilotPolicyConfig({ pilot_enabled: true }, {}),
    };
    const r5Res = evaluateConvergence(r5Input);
    expect(r5Res.decision).toBe("allow_converging_continue");
    expect(r5Res.next_allowed_round).toBe(6);

    // 7b: Explicit persisted max_rounds=2 stops R2; lifting/raising lets H2 succeed (local & hosted)
    const s = seedConvergingTwoRounds("feat/t7-max-rounds-retry");
    const stateFile = convergenceStatePath(s.fx.env, s.fx.slug, s.fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ pilot_config: { max_rounds: 2 } }) + "\n");

    const gH1 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: s.fx.readSummary(), ledger: s.fx.readLedger(), nowMs: s.nowMs });
    expect(gH1.allowed).toBe(false);
    expect(gH1.decision?.decision).toBe("hard_stop_after_r4");

    const refusalReason = `PR_ROUND_CAP: branch=${s.fx.branch} rounds=2/2 (${gH1.reason})`;
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: refusalReason });
    const prBody = mkPrStopBody({ head: s.h2, tree: s.t2, run: "t7-stop", reason: refusalReason });

    // Commit H2 and lift explicit limit (max_rounds: null)
    s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 max_rounds lifted");
    fs.writeFileSync(stateFile, JSON.stringify({ pilot_config: { max_rounds: null } }) + "\n");

    const localGate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, { kind: "pass", nextStep: "full", base: "main" });
    expect(localGate?.allowed, localGate?.reason).toBe(true);
    expect(localGate?.mode).toBe("convergence-continue");
    expect(localGate?.convergenceRound).toBe(3);

    const hostedGate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, { kind: "pass", nextStep: "full", base: "main", prBody });
    expect(hostedGate?.allowed, hostedGate?.reason).toBe(true);
    expect(hostedGate?.mode).toBe("convergence-continue");
  }, 30_000);

  test("T8 (max_rounds_negative_control): persisting explicit finite max_rounds still stops H2 in evaluator and active guard without permanent lock", () => {
    const s = seedConvergingTwoRounds("feat/t8-max-rounds-neg");
    const stateFile = convergenceStatePath(s.fx.env, s.fx.slug, s.fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ pilot_config: { max_rounds: 2 } }) + "\n");

    const gH1 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: s.fx.readSummary(), ledger: s.fx.readLedger(), nowMs: s.nowMs });
    expect(gH1.decision?.decision).toBe("hard_stop_after_r4");
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: `PR_ROUND_CAP: (${gH1.reason})` });

    // Commit H2 while keeping explicit max_rounds=2
    s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 cap still set");
    const led = s.fx.readLedger();
    const sum = s.fx.readSummary();
    expect(hasAuthoritativePriorStopLock(led, sum.stops)).toBe(false);

    const gH2 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: sum, ledger: led, nowMs: s.nowMs });
    expect(gH2.allowed).toBe(false);
    expect(gH2.decision?.decision).toBe("hard_stop_after_r4");

    const activeGuard = checkActiveConvergenceGuard(s.fx.repoDir, s.fx.env, {
      summary: sum, ledger: led, effectiveRound: 3, cleanUnchangedTree: true, nowMs: s.nowMs,
    });
    expect(activeGuard.allowed).toBe(false);
    expect(activeGuard.reason).toContain("exceeds persisted max_rounds=2");
  }, 30_000);

  test("T9 (parity_d2_local_hosted_bridge): all 4 D2 categories & attempt-scoped config typos return false identically across local, hosted, bridge, and shadow", () => {
    const h1 = "1".repeat(40);
    const t1 = "a".repeat(40);
    const h2 = "2".repeat(40);
    const t2 = "b".repeat(40);
    const isSupAtH2 = (s: ShadowBranchStop) =>
      branchStarts.isSupersededCapRefusal(s, { head: h2, tree: t2 }, { rounds: 2, cap: 2, records: [] });

    const attemptScopedReasons = [
      // Risk escalation (bare + dispatch)
      "stop_risk_escalation",
      "risk_escalation_detected",
      "PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence stopped (stop_risk_escalation: risk_escalation_detected))",
      // Lineage violation (bare + dispatch)
      "stop_lineage_violation",
      "lineage_violation",
      "counter_reset_detected",
      "missing_supersedes_ref",
      "PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence stopped (stop_lineage_violation: counter_reset_detected,missing_supersedes_lineage))",
      // Anti-hindsight (bare + dispatch)
      "stop_anti_hindsight_violation",
      "anti_hindsight",
      "future_round_timestamp",
      "PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence stopped (stop_anti_hindsight_violation: anti_hindsight_violation))",
      "PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence fail-closed: future_round_timestamp)",
      // Round 4 / explicit max_rounds (bare + dispatch + active ceiling)
      "hard_stop_after_r4",
      "PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence stopped (hard_stop_after_r4: hard_stop_after_r4_no_r5_loop))",
      "active convergence round 3 exceeds persisted max_rounds=2; halting active convergence round",
      // Attempt-scoped operator env/config typos
      "invalid_fail_closed",
      "review_cap_mode=fixed2 (env:invalid_fail_closed); enforcing hard 2-round review cap",
      "invalid GSTACK_OBJECTIVE_COST_USD; halting active convergence round",
    ];

    for (const reason of attemptScopedReasons) {
      const capStop: ShadowBranchStop = { at: new Date().toISOString(), head: h1, tree: t1, rounds: 2, cap: 2, reason, unresolved_blockers: ["b1"], source: "cap-refusal" };
      const ledger: ShadowBranchLedger = { branch: "feat/x", slug: "s", rounds: [], stops: [capStop] };
      const prBody = mkPrStopBody({ head: h1, tree: t1, run: "t9", reason });

      expect(isPermanentStopLock(capStop), `policy(${reason})`).toBe(false);
      expect(isPermanentConvergenceStop(capStop), `local(${reason})`).toBe(false);
      expect(isPermanentReceiptStop({ mark: "stop", reason, review_loop: { passes: 2, blocking_found: 1 } }), `hosted(${reason})`).toBe(false);
      expect(hasAuthoritativePriorStopLock(ledger, [capStop], prBody, isSupAtH2), `bridge(${reason})`).toBe(false);
      expect(hasPriorLockedStop(ledger, [capStop], prBody, { isSupersededStop: isSupAtH2 }), `shadow(${reason})`).toBe(false);
    }
  }, 30_000);

  test("T10 (parity_controls_local_hosted_bridge): real permanent controls return true across all predicates; reversible/transient controls return false across all predicates", () => {
    const h1 = "1".repeat(40);
    const t1 = "a".repeat(40);
    const permanentReasons = [
      "stop_critical_defect",
      "PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence stopped (stop_critical_defect: unresolved_critical_defect,risk_escalation_detected))",
      "stop_severe_regression",
      "PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence stopped (stop_severe_regression: serious_regression_detected))",
      "stop_objective_cost_ceiling",
      "cumulative objective cost ($160.00) reached ceiling ($150.00); halting active convergence round",
      "stop_objective_elapsed_ceiling",
      "cumulative objective elapsed time (90000s) reached ceiling (24h); halting active convergence round",
      "stop_captain_rescope",
      "stop_scope_drift",
      "stop_retroactive_unlock_forbidden",
    ];
    for (const reason of permanentReasons) {
      const stop: ShadowBranchStop = { at: new Date().toISOString(), head: h1, tree: t1, rounds: 2, cap: 2, reason, unresolved_blockers: [], source: "cap-refusal" };
      const ledger: ShadowBranchLedger = { branch: "feat/x", slug: "s", rounds: [], stops: [stop] };
      const prBody = mkPrStopBody({ head: h1, tree: t1, run: "t10-perm", reason });

      expect(isPermanentStopLock(stop), `policy(${reason})`).toBe(true);
      expect(isPermanentConvergenceStop(stop), `local(${reason})`).toBe(true);
      expect(isPermanentReceiptStop({ mark: "stop", reason, review_loop: { passes: 1, blocking_found: 0 } }), `hosted(${reason})`).toBe(true);
      expect(hasAuthoritativePriorStopLock(ledger, [stop], prBody), `bridge(${reason})`).toBe(true);
      expect(hasPriorLockedStop(ledger, [stop], prBody), `shadow(${reason})`).toBe(true);
    }

    const reversibleReasons = [
      "fixed2",
      "review_cap_mode=fixed2",
      "review_cap_mode=fixed2 (env:fixed2); enforcing hard 2-round review cap",
      "rollback_active",
      "working_tree_dirty",
      "dirty_tree",
    ];
    for (const reason of reversibleReasons) {
      const stop: ShadowBranchStop = { at: new Date().toISOString(), head: h1, tree: t1, rounds: 2, cap: 2, reason, unresolved_blockers: [], source: "cap-refusal" };
      const ledger: ShadowBranchLedger = { branch: "feat/x", slug: "s", rounds: [], stops: [stop] };
      const prBody = mkPrStopBody({ head: h1, tree: t1, run: "t10-rev", reason });

      expect(isPermanentStopLock(stop), `policy(${reason})`).toBe(false);
      expect(isPermanentConvergenceStop(stop), `local(${reason})`).toBe(false);
      expect(isPermanentReceiptStop({ mark: "stop", reason, review_loop: { passes: 2, blocking_found: 1 } }), `hosted(${reason})`).toBe(false);
      expect(hasAuthoritativePriorStopLock(ledger, [stop], prBody), `bridge(${reason})`).toBe(false);
      expect(hasPriorLockedStop(ledger, [stop], prBody), `shadow(${reason})`).toBe(false);
    }
  }, 30_000);

  test("T11 (d1_explicit_human_stop_preserved): explicit human D1 stop stays locked locally & hosted and resists reversible --reason downgrade; D1b preserves permanent reason", () => {
    const fx = makeParityRepo("feat/t11-d1-human-stop");
    const h1 = fx.head();
    const t1 = fx.tree();
    const ts1 = new Date(Date.now() - 60_000).toISOString();
    fx.appendReviewRow(mkVerifiedRow({ pass: 1, head: h1, tree: t1, ts: ts1, findings: [], status: "clean" }));

    const prBodyPath = path.join(fx.root, "pr-body.md");
    fs.writeFileSync(prBodyPath, "## Summary\n\nD1 human stop test.\n");
    const humanReason = "Human stop: architecture rejected by owner";
    const stopRes = spawnSync(
      "bun",
      [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", prBodyPath, "--run", "d1-human-1", "--since", new Date(Date.now() - 120_000).toISOString(), "--reason", humanReason],
      { cwd: fx.repoDir, env: fx.env, encoding: "utf8", timeout: 30_000 },
    );
    expect(stopRes.status, String(stopRes.stdout) + String(stopRes.stderr)).toBe(0);

    const prBody = fs.readFileSync(prBodyPath, "utf8");
    const runs = receiptRuns(prBody);
    expect(runs.at(-1)?.mark).toBe("stop");
    expect(runs.at(-1)?.reason).toBe(humanReason);
    expect(isPermanentReceiptStop(runs.at(-1)!)).toBe(true);

    const ledAfterStop = fx.readLedger();
    const localStop = ledAfterStop.stops.at(-1)!;
    expect(localStop.source).toBe("stop");
    expect(localStop.reason).toBe(humanReason);
    expect(isPermanentConvergenceStop(localStop)).toBe(true);
    expect(hasAuthoritativePriorStopLock(ledAfterStop, ledAfterStop.stops)).toBe(true);
    expect(hasPriorLockedStop(ledAfterStop, ledAfterStop.stops)).toBe(true);

    // Advance to H2 (zero blockers) and authorize Captain read-only review at H2
    const c2 = fx.commitFile("app.ts", "export const v = 2;\n", "h2 after human stop");
    const roAuth = spawnSync(
      "bun",
      [...bunIsolationArgs(), APPROVALS_BIN, "add", "--ask", "read-only verify", "--words", "approve read-only", "--by", "Captain", "--scope", `read_only_review ${c2.head}`, "--outcome", "approved"],
      { cwd: fx.repoDir, env: fx.env, encoding: "utf8", timeout: 30_000 },
    );
    expect(roAuth.status, String(roAuth.stdout) + String(roAuth.stderr)).toBe(0);

    // Local parity at H2: unresolvedCapStopAt, read-only-verify, and normal dispatch ALL stay locked (no prBody passed!)
    const localCap = branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { branch: fx.branch, head: c2.head, tree: c2.tree, base: "main" });
    expect(localCap.blocked).toBe(true);
    if (localCap.blocked) expect(localCap.reason).toContain("stop_retroactive_unlock_forbidden");

    const localRo = branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: "pass", nextStep: "full", readOnly: true, base: "main" });
    expect(localRo?.allowed).toBe(false);
    expect(localRo?.reason).toContain("stop_retroactive_unlock_forbidden");

    const localNorm = branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: "pass", nextStep: "full", base: "main" });
    expect(localNorm?.allowed).toBe(false);
    expect(localNorm?.reason).toContain("stop_retroactive_unlock_forbidden");

    // Hosted fresh checkout parity at H2: prBody alone locks dispatch AND unresolvedCapStopAt
    const fresh = makeParityRepo("feat/t11-fresh-hosted");
    const freshC2 = fresh.commitFile("app.ts", "export const v = 2;\n", "fresh h2");
    const hostedGate = branchRounds.evaluateDispatchGate(fresh.repoDir, fresh.env, { kind: "pass", nextStep: "full", base: "main", prBody });
    expect(hostedGate?.allowed).toBe(false);
    expect(hostedGate?.reason).toContain("stop_retroactive_unlock_forbidden");
    const hostedCap = branchRounds.unresolvedCapStopAt(fresh.repoDir, fresh.env, { branch: fresh.branch, head: freshC2.head, tree: freshC2.tree, body: prBody, base: "main" });
    expect(hostedCap.blocked).toBe(true);
    if (hostedCap.blocked) expect(hostedCap.reason).toContain("stop_retroactive_unlock_forbidden");

    // Attempt downgrade with reversible --reason "working_tree_dirty" and "fixed2" -> MUST NOT downgrade!
    for (const badReason of ["working_tree_dirty", "fixed2"]) {
      const dg = spawnSync(
        "bun",
        [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", prBodyPath, "--run", `d1-dg-${badReason}`, "--since", new Date(Date.now() - 120_000).toISOString(), "--reason", badReason],
        { cwd: fx.repoDir, env: fx.env, encoding: "utf8", timeout: 30_000 },
      );
      expect(dg.status, String(dg.stdout) + String(dg.stderr)).toBe(0);
      const updatedBody = fs.readFileSync(prBodyPath, "utf8");
      const latestRun = receiptRuns(updatedBody).at(-1)!;
      expect(latestRun.reason).toBe(humanReason);
      expect(isPermanentReceiptStop(latestRun)).toBe(true);
      const latestLocal = fx.readLedger().stops.at(-1)!;
      expect(latestLocal.reason).toBe(humanReason);
      expect(latestLocal.reversible_opt_out).toBeUndefined();
      expect(isPermanentConvergenceStop(latestLocal)).toBe(true);
    }

    // D1b: gstack-ship-receipt stop never drops an existing real permanent convergence stop reason (stop_objective_cost_ceiling)
    const fxCost = makeParityRepo("feat/t11-d1b-cost-preserve");
    const hc1 = fxCost.head();
    const tc1 = fxCost.tree();
    const tsCost = new Date(Date.now() - 60_000).toISOString();
    fxCost.appendReviewRow(mkVerifiedRow({ pass: 1, head: hc1, tree: tc1, ts: tsCost, findings: [], status: "clean" }));
    const costReason = "PR_ROUND_CAP: branch=feat/t11-d1b-cost-preserve rounds=2/2 (convergence stopped (stop_objective_cost_ceiling: objective_cost_ceiling_reached))";
    branchRounds.recordCapRefusal(fxCost.repoDir, fxCost.env, { reason: costReason });
    const costBodyPath = path.join(fxCost.root, "cost-pr.md");
    fs.writeFileSync(costBodyPath, "## Summary\n\nCost ceiling stop.\n");
    const costStop = spawnSync(
      "bun",
      [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", costBodyPath, "--run", "d1b-cost-1", "--since", new Date(Date.now() - 120_000).toISOString(), "--reason", "working_tree_dirty"],
      { cwd: fxCost.repoDir, env: fxCost.env, encoding: "utf8", timeout: 30_000 },
    );
    expect(costStop.status, String(costStop.stdout) + String(costStop.stderr)).toBe(0);
    const costRun = receiptRuns(fs.readFileSync(costBodyPath, "utf8")).at(-1)!;
    expect(costRun.reason).toContain("stop_objective_cost_ceiling");
    expect(isPermanentReceiptStop(costRun)).toBe(true);
    expect(fxCost.readLedger().stops.at(-1)?.reason).toContain("stop_objective_cost_ceiling");
  }, 30_000);

  test("T12 (history_preserved_on_retry): corrected retry H2 after attempt-scoped D2 stop leaves prior ledger.stops and review-log.jsonl intact (append-only)", () => {
    const s = seedConvergingTwoRounds("feat/t12-history-preserved");
    const stateFile = convergenceStatePath(s.fx.env, s.fx.slug, s.fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ pilot_config: { max_rounds: 2 } }) + "\n");

    const gH1 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: s.fx.readSummary(), ledger: s.fx.readLedger(), nowMs: s.nowMs });
    expect(gH1.decision?.decision).toBe("hard_stop_after_r4");
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: `PR_ROUND_CAP: (${gH1.reason})` });

    const priorStopsSnapshot = structuredClone(s.fx.readLedger().stops);
    const priorLogSnapshot = fs.readFileSync(s.fx.reviewLogPath(), "utf8");
    expect(priorStopsSnapshot.length).toBe(1);
    expect(priorStopsSnapshot[0]!.reason).toContain("hard_stop_after_r4");

    // Lift explicit cap, commit H2, and admit Round 3 via recordDispatchedRound
    s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 corrected retry");
    fs.writeFileSync(stateFile, JSON.stringify({ pilot_config: { max_rounds: null } }) + "\n");
    const outDir = path.join(s.fx.root, "out-p3");
    fs.mkdirSync(outDir, { recursive: true });
    const rec = branchRounds.recordDispatchedRound(s.fx.repoDir, s.fx.env, {
      out: outDir, passId: "p3", ledger: path.join(outDir, "review-ledger.jsonl"),
      merged: path.join(outDir, "merged.jsonl"), base: "main", nextStep: "full", pass: 2, last: "full",
    });
    expect(rec.ok, !rec.ok ? rec.gate.reason : "").toBe(true);

    // Append-only history preserved byte-for-byte
    const afterLedger = s.fx.readLedger();
    expect(afterLedger.stops.slice(0, priorStopsSnapshot.length)).toEqual(priorStopsSnapshot);
    const afterLog = fs.readFileSync(s.fx.reviewLogPath(), "utf8");
    expect(afterLog.startsWith(priorLogSnapshot)).toBe(true);
  }, 30_000);
});
