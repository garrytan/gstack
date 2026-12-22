/**
 * Unified local/hosted/bridge/shadow stop permanence policy parity, FUTURE_CLOCK_SKEW_MS
 * alignment, D1 explicit human stop preservation, and T1-T12 behavioral matrix
 * across local, hosted, bridge, and shadow convergence paths.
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
  evaluateStatelessContinuationPolicy,
  hasAuthoritativePriorStopLock,
} from "../lib/review-convergence-bridge";
import {
  deriveAuthoritativeConvergenceInput,
  resolveAuthoritativeRowFindings,
  scanAuthoritativeReviewLog,
} from "../lib/review-convergence-log";
import { convergenceStatePath, hasPriorLockedStop } from "../lib/review-convergence-shadow";
import { isLegacyReasonlessCapStopReconciled, isReceiptStopPermanentWithLedger, isStopPermanentWithLedger, pinStep9FindingsVoiceClass } from "../lib/review-convergence-voices";
import {
  CONVERGENCE_ROLLBACK_ENV,
  CONVERGENCE_SCHEMA_VERSION_V2,
  CONVERGENCE_TOGGLE_ENV,
  FUTURE_CLOCK_SKEW_MS,
  MAX_UNKNOWN_ORPHAN_SECONDS,
  computeActiveReviewSeconds,
  resolveRoundLastActivityMs,
  isAttemptScopedStopReason,
  isHardPermanentStopLock,
  isPermanentConvergenceStop,
  isPermanentReceiptStop,
  isPermanentStopLock,
  isTransientOrReversibleStop,
  isTransientOrReversibleStopReason,
  sanitizeStopReason,
  type DecisionPointInput,
  type Finding,
  type ShadowBranchLedger,
  type ShadowBranchStop,
} from "../lib/review-convergence-types";
import { earliestRecordStartMs, isMachineLocalRefusalReason, isReversibleTwoRoundCapReason } from "../lib/review-stop-policy";
import { publicReceiptLeaks, receiptRuns } from "../lib/ship-receipt";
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
  summary?: string;
  raised_by?: string;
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
  delete env.GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS;
  delete env.GSTACK_OBJECTIVE_ENFORCE_WALL_CLOCK;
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

describe("Unified stop permanence policy, clock-skew alignment, D1 parity & convergence regression matrix (T1-T20)", () => {
  test("T1 (dead risk_escalation removed + prior stop_risk_escalation compatibility): converging R2 ignores dead risk_escalation_detected and prior hosted stop_risk_escalation does not lock", () => {
    const s = seedConvergingTwoRounds("feat/t1-risk-retry", { r2RiskEscalation: true });
    const gH1 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: s.fx.readSummary(), ledger: s.fx.readLedger(), nowMs: s.nowMs });
    expect(gH1.allowed).toBe(true);
    expect(gH1.decision?.decision).toBe("allow_converging_continue");
    expect(gH1.decision?.can_ship).toBe(false);

    // Historical stop_risk_escalation cap-refusal on local ledger / hosted PR body still stays attempt-scoped (does not lock H2)
    const refusalReason = `PR_ROUND_CAP: branch=${s.fx.branch} rounds=2/2 (stop_risk_escalation)`;
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: refusalReason });
    const prBody = mkPrStopBody({ head: s.h2, tree: s.t2, run: "t1-stop", reason: refusalReason });

    const c3 = s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 continue");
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

  test("T2 (dead risk_escalation stays non-blocking on H2 while unresolved blockers keep can_ship=false)", () => {
    const s = seedConvergingTwoRounds("feat/t2-risk-neg", { r2RiskEscalation: true });
    const gH1 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: s.fx.readSummary(), ledger: s.fx.readLedger(), nowMs: s.nowMs });
    expect(gH1.allowed).toBe(true);
    expect(gH1.decision?.decision).toBe("allow_converging_continue");

    const c3 = s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 flag persists");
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
    expect(gH2.allowed).toBe(true);
    expect(gH2.decision?.decision).toBe("allow_converging_continue");
    expect(gH2.decision?.can_ship).toBe(false);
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
    // Broken lineage (missing supersedes_ref without counter reset) is attempt-scoped and recovers when repaired on H2
    fs.writeFileSync(stateFile, JSON.stringify({
      lineage: {
        objective_id: "obj-t3",
        owner_captain: "GSTA-36",
        objective_started_at_utc: new Date(s.nowMs - 600_000).toISOString(),
        predecessor_attempts: [pred],
        supersedes_ref: null,
        material_redesign_declared: false,
        inherited_reproducers: [],
        claimed_cumulative_rounds: 3,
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

    // Commit H2 WITHOUT repairing lineage: counter_reset_detected is a permanent integrity lock
    s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 unrepaired lineage");
    const led = s.fx.readLedger();
    const sum = s.fx.readSummary();
    expect(hasAuthoritativePriorStopLock(led, sum.stops)).toBe(true);
    const gH2 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: sum, ledger: led, nowMs: s.nowMs });
    expect(gH2.allowed).toBe(false);
    expect(gH2.reason).toContain("stop_retroactive_unlock_forbidden");
  }, 30_000);

  test("T5 (anti_hindsight_permanent_lock): benign <=5s skew passes; real future timestamp triggers permanent tamper stop lock across H2 (local & hosted)", () => {
    // 5a: Benign +3.5s and exact +5.0s clock skew pass cleanly without false stop_anti_hindsight_violation
    for (const skewMs of [3_500, FUTURE_CLOCK_SKEW_MS]) {
      const sk = seedConvergingTwoRounds(`feat/t5-skew-${skewMs}`, { r2TsOffsetMs: skewMs });
      const gSkew = evaluateLiveConvergenceGate(sk.fx.repoDir, sk.fx.env, { summary: sk.fx.readSummary(), ledger: sk.fx.readLedger(), nowMs: sk.nowMs });
      expect(gSkew.allowed, `skew=${skewMs}ms reason=${gSkew.reason}`).toBe(true);
      expect(gSkew.decision?.decision).toBe("allow_converging_continue");
    }

    // 5b: Real future predecessor timestamp (>5s) stops with stop_anti_hindsight_violation and stays permanently locked across H2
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

    // Commit H2 and rewrite timestamps: stop_anti_hindsight_violation stays a permanent tamper/integrity stop lock (local & hosted)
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
    expect(localGate?.allowed, localGate?.reason).toBe(false);
    expect(localGate?.reason).toContain("stop_retroactive_unlock_forbidden");

    const hostedGate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, { kind: "pass", nextStep: "full", base: "main", prBody });
    expect(hostedGate?.allowed, hostedGate?.reason).toBe(false);
    expect(hostedGate?.reason).toContain("stop_retroactive_unlock_forbidden");
  }, 30_000);

  test("T6 (anti_hindsight_negative_control): >5s future timestamp or forbidden hindsight key on H2 stays permanently locked / fails closed", () => {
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
    expect(hasAuthoritativePriorStopLock(led, sum.stops)).toBe(true);
    const gH2 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: sum, ledger: led, nowMs: s.nowMs });
    expect(gH2.allowed).toBe(false);
    expect(gH2.reason).toContain("stop_retroactive_unlock_forbidden");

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

    // 7b: Persisted max_rounds=2 no longer imposes hard_stop_after_r4; historical hard_stop_after_r4 records remain attempt-scoped
    const s = seedConvergingTwoRounds("feat/t7-max-rounds-retry");
    const stateFile = convergenceStatePath(s.fx.env, s.fx.slug, s.fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ pilot_config: { max_rounds: 2 } }) + "\n");

    const gH1 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: s.fx.readSummary(), ledger: s.fx.readLedger(), nowMs: s.nowMs });
    expect(gH1.allowed).toBe(true);
    expect(gH1.decision?.decision).toBe("allow_converging_continue");

    const refusalReason = `PR_ROUND_CAP: branch=${s.fx.branch} rounds=2/2 (hard_stop_after_r4)`;
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: refusalReason });
    const prBody = mkPrStopBody({ head: s.h2, tree: s.t2, run: "t7-stop", reason: refusalReason });

    s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 after legacy hard_stop_after_r4");
    const localGate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, { kind: "pass", nextStep: "full", base: "main" });
    expect(localGate?.allowed, localGate?.reason).toBe(true);
    expect(localGate?.mode).toBe("convergence-continue");
    expect(localGate?.convergenceRound).toBe(3);

    const hostedGate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, { kind: "pass", nextStep: "full", base: "main", prBody });
    expect(hostedGate?.allowed, hostedGate?.reason).toBe(true);
    expect(hostedGate?.mode).toBe("convergence-continue");
  }, 30_000);

  test("T8 (max_rounds_removed): persisted legacy max_rounds=2 no longer halts H2 in evaluator or active guard", () => {
    const s = seedConvergingTwoRounds("feat/t8-max-rounds-neg");
    const stateFile = convergenceStatePath(s.fx.env, s.fx.slug, s.fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ pilot_config: { max_rounds: 2 } }) + "\n");

    s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 with legacy max_rounds");
    const led = s.fx.readLedger();
    const sum = s.fx.readSummary();
    expect(hasAuthoritativePriorStopLock(led, sum.stops)).toBe(false);

    const gH2 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: sum, ledger: led, nowMs: s.nowMs });
    expect(gH2.allowed).toBe(true);
    expect(gH2.decision?.decision).toBe("allow_converging_continue");

    const activeGuard = checkActiveConvergenceGuard(s.fx.repoDir, s.fx.env, {
      summary: sum, ledger: led, effectiveRound: 3, cleanUnchangedTree: true, nowMs: s.nowMs,
    });
    expect(activeGuard.allowed).toBe(true);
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
      // Non-tamper lineage violation (bare + dispatch without counter reset)
      "stop_lineage_violation",
      "lineage_violation",
      "missing_supersedes_ref",
      "PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence stopped (stop_lineage_violation: missing_supersedes_lineage))",
      // Attempt-scoped future review-log timestamp (clock skew >5s without anti-hindsight tamper lock)
      "future_round_timestamp",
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
      "stop_objective_elapsed_ceiling",
      "cumulative objective elapsed time (90000s) reached ceiling (24h); halting active convergence round",
      "stop_captain_rescope",
      "stop_scope_drift",
      "stop_anti_hindsight_violation",
      "anti_hindsight",
      "PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence stopped (stop_anti_hindsight_violation: anti_hindsight_violation))",
      "counter_reset_detected",
      "PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence stopped (stop_lineage_violation: counter_reset_detected,missing_supersedes_lineage))",
      "prior_r171_stop_locked",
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

    const machineLocalRefusalReasons = [
      "stop_objective_cost_ceiling",
      "cumulative objective cost ($160.00) reached ceiling ($150.00); halting active convergence round",
      "stop_churning",
      "PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence stopped (stop_churning: no_net_progress))",
      "convergence fail-closed: persisted_state_corrupt_json",
      "stop_retroactive_unlock_forbidden",
    ];
    for (const reason of machineLocalRefusalReasons) {
      const stop: ShadowBranchStop = { at: new Date().toISOString(), head: h1, tree: t1, rounds: 2, cap: 2, reason, unresolved_blockers: [], source: "cap-refusal" };
      const ledger: ShadowBranchLedger = { branch: "feat/x", slug: "s", rounds: [], stops: [stop] };
      const prBody = mkPrStopBody({ head: h1, tree: t1, run: "t10-local", reason });
      const hostedPermanent = !/persisted_state_corrupt_json/i.test(reason);

      expect(isMachineLocalRefusalReason(reason), `machineLocal(${reason})`).toBe(true);
      expect(isPermanentStopLock(stop), `policy(${reason})`).toBe(false);
      expect(isPermanentConvergenceStop(stop), `local(${reason})`).toBe(false);
      expect(hasAuthoritativePriorStopLock(ledger, [stop]), `bridge-local(${reason})`).toBe(false);
      expect(hasPriorLockedStop(ledger, [stop]), `shadow-local(${reason})`).toBe(false);
      expect(isPermanentReceiptStop({ mark: "stop", reason, review_loop: { passes: 1, blocking_found: 0 } }), `hosted(${reason})`).toBe(hostedPermanent);
      expect(hasAuthoritativePriorStopLock(ledger, [stop], prBody), `bridge-hosted(${reason})`).toBe(hostedPermanent);
      expect(hasPriorLockedStop(ledger, [stop], prBody), `shadow-hosted(${reason})`).toBe(hostedPermanent);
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

    // D1b: gstack-ship-receipt stop never drops an existing real permanent convergence stop reason (stop_objective_elapsed_ceiling)
    const fxCost = makeParityRepo("feat/t11-d1b-elapsed-preserve");
    const hc1 = fxCost.head();
    const tc1 = fxCost.tree();
    const tsCost = new Date(Date.now() - 60_000).toISOString();
    fxCost.appendReviewRow(mkVerifiedRow({ pass: 1, head: hc1, tree: tc1, ts: tsCost, findings: [], status: "clean" }));
    const elapsedReason = "PR_ROUND_CAP: branch=feat/t11-d1b-elapsed-preserve rounds=2/2 (convergence stopped (stop_objective_elapsed_ceiling: objective_elapsed_ceiling_reached))";
    branchRounds.recordCapRefusal(fxCost.repoDir, fxCost.env, { reason: elapsedReason });
    const costBodyPath = path.join(fxCost.root, "elapsed-pr.md");
    fs.writeFileSync(costBodyPath, "## Summary\n\nElapsed ceiling stop.\n");
    const costStop = spawnSync(
      "bun",
      [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", costBodyPath, "--run", "d1b-elapsed-1", "--since", new Date(Date.now() - 120_000).toISOString(), "--reason", "working_tree_dirty"],
      { cwd: fxCost.repoDir, env: fxCost.env, encoding: "utf8", timeout: 30_000 },
    );
    expect(costStop.status, String(costStop.stdout) + String(costStop.stderr)).toBe(0);
    const costRun = receiptRuns(fs.readFileSync(costBodyPath, "utf8")).at(-1)!;
    expect(costRun.reason).toContain("stop_objective_elapsed_ceiling");
    expect(isPermanentReceiptStop(costRun)).toBe(true);
    expect(fxCost.readLedger().stops.at(-1)?.reason).toContain("stop_objective_elapsed_ceiling");
  }, 30_000);

  test("T12 (history_preserved_on_retry): corrected retry H2 after attempt-scoped D2 stop leaves prior ledger.stops and review-log.jsonl intact (append-only)", () => {
    const s = seedConvergingTwoRounds("feat/t12-history-preserved");
    const stateFile = convergenceStatePath(s.fx.env, s.fx.slug, s.fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const predStopped = new Date(s.nowMs - 300_000).toISOString();
    const pred = {
      pr_ref: "garrytan/gstack#5012",
      head_sha: "1".repeat(40),
      rounds_used: 1,
      cumulative_cost_usd: 10,
      wall_time_seconds: 600,
      stopped_at_utc: predStopped,
    };
    // Trigger attempt-scoped stop_lineage_violation (missing supersedes_ref, without counter reset)
    fs.writeFileSync(stateFile, JSON.stringify({ lineage: { predecessor_attempts: [pred] } }) + "\n");

    const gH1 = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: s.fx.readSummary(), ledger: s.fx.readLedger(), nowMs: s.nowMs });
    expect(gH1.decision?.decision).toBe("stop_lineage_violation");
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: `PR_ROUND_CAP: (${gH1.reason})` });

    const priorStopsSnapshot = structuredClone(s.fx.readLedger().stops);
    const priorLogSnapshot = fs.readFileSync(s.fx.reviewLogPath(), "utf8");
    expect(priorStopsSnapshot.length).toBe(1);
    expect(priorStopsSnapshot[0]!.reason).toContain("stop_lineage_violation");

    // Repair lineage supersedes_ref, commit H2, and admit Round 3 via recordDispatchedRound
    s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 corrected retry");
    fs.writeFileSync(stateFile, JSON.stringify({ lineage: { supersedes_ref: "garrytan/gstack#5012", material_redesign_declared: true, material_redesign_rationale: "Repaired lineage metadata on H2", architectural_delta_summary: "Delta on H2", predecessor_attempts: [pred] } }) + "\n");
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

  test("T13 (Bug 1 — legacy PR_ROUND_CAP reversible unlock + permanent/D1 controls): legacy 2-round cap-refusal unlocks convergence-continue while permanent & D1 stops stay locked", () => {
    const s = seedConvergingTwoRounds("feat/t13-legacy-cap-unlock");
    const legacyReason = `PR_ROUND_CAP: branch=${s.fx.branch} rounds=2/2 head=${s.h2} tree=${s.t2} wtree=${s.t2} dirty=false (branch ${s.fx.branch} reached the 2-round review cap (2/2) at head ${s.h2.slice(0, 12)} tree ${s.t2.slice(0, 12)}; refusing further automated review dispatch until human disposition)`;
    const legacyCleanReason = `PR_ROUND_CAP: branch=${s.fx.branch} rounds=2/2 head=${s.h2} tree=${s.t2} wtree=${s.t2} dirty=false (branch ${s.fx.branch} already spent 2/2 review rounds and holds valid clean evidence on exact HEAD ${s.h2.slice(0, 12)} tree ${s.t2.slice(0, 12)}; refusing a third automated review round)`;

    for (const reason of [legacyReason, legacyCleanReason]) {
      const capStop: ShadowBranchStop = { at: new Date(s.nowMs - 5_000).toISOString(), head: s.h2, tree: s.t2, rounds: 2, cap: 2, reason, unresolved_blockers: ["rc-1"], source: "cap-refusal" };
      const ledger: ShadowBranchLedger = { branch: s.fx.branch, slug: s.fx.slug, rounds: [], stops: [capStop] };
      const prBody = mkPrStopBody({ head: s.h2, tree: s.t2, run: "legacy-111", reason });
      expect(isTransientOrReversibleStopReason(reason), `reason(${reason})`).toBe(true);
      expect(isTransientOrReversibleStop(capStop), `stop(${reason})`).toBe(true);
      expect(isPermanentStopLock(capStop)).toBe(false);
      expect(isPermanentConvergenceStop(capStop)).toBe(false);
      expect(isPermanentReceiptStop({ mark: "stop", reason, review_loop: { passes: 2, blocking_found: 1 } })).toBe(false);
      expect(hasAuthoritativePriorStopLock(ledger, [capStop], prBody)).toBe(false);
      expect(hasPriorLockedStop(ledger, [capStop], prBody)).toBe(false);
    }

    // Live dispatch gate admits Round 3 convergence-continue despite prior legacy cap-refusal & hosted legacy stop receipt
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: legacyReason });
    const hostedLegacyBody = mkPrStopBody({ head: s.h2, tree: s.t2, run: "legacy-111", reason: legacyReason });
    const gate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, {
      base: "main", kind: "pass", nextStep: "full", pass: 2, last: "full", prBody: hostedLegacyBody,
    });
    expect(gate?.allowed, gate?.reason).toBe(true);
    expect(gate?.mode).toBe("convergence-continue");
    expect(gate?.convergenceRound).toBe(3);

    // Negative controls: real permanent convergence stop (even with crafted legacy substring) & D1 explicit human stops stay locked
    const craftedPerm = `PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence stopped (stop_critical_defect: unresolved_critical_defect); reached the 2-round review cap (2/2))`;
    expect(isTransientOrReversibleStopReason(craftedPerm)).toBe(false);
    expect(isPermanentStopLock({ source: "cap-refusal", reason: craftedPerm, rounds: 2 })).toBe(true);
    const d1Human: ShadowBranchStop = { at: new Date().toISOString(), head: s.h2, tree: s.t2, rounds: 1, cap: 2, reason: "Human stop: architecture rejected", unresolved_blockers: [], source: "stop" };
    expect(isTransientOrReversibleStop(d1Human)).toBe(false);
    expect(isPermanentStopLock(d1Human)).toBe(true);
    // A stop whose whole reason is the retired cap marker locks nothing; the same stop with no reason, or marked as a human's, still locks
    const bareCapStop: ShadowBranchStop = { at: new Date().toISOString(), head: s.h2, tree: s.t2, rounds: 2, cap: 2, reason: "PR_ROUND_CAP", unresolved_blockers: ["rc-1"], source: "stop" };
    expect(isTransientOrReversibleStop(bareCapStop)).toBe(false);
    expect(isPermanentStopLock(bareCapStop)).toBe(false);
    expect(isPermanentStopLock({ ...bareCapStop, reason: undefined })).toBe(true);
    expect(isPermanentStopLock({ ...bareCapStop, explicit_human_stop: true })).toBe(true);
  }, 30_000);

  test("T14 (Bug 2 — same-(H,T) fix-round readOnlyKeys preservation + genuine read_only negative control): Pass-2 fix + Pass-3 read_only on same head:tree preserves Pass 2 and keeps Pass 3 readOnly", () => {
    const s = seedConvergingTwoRounds("feat/t14-readonly-same-ht");
    const tRoStart = new Date(s.nowMs - 20_000).toISOString();
    const tRoEnd = new Date(s.nowMs - 10_000).toISOString();

    // Case A: Pass-3 read_only:true in ledger on same (H2, T2) while only Pass-2 fix row exists in review-log.jsonl
    const ledA = s.fx.readLedger();
    ledA.rounds.push({
      id: "r3-ro", round_kind: "full", source: "dispatch", head: s.h2, tree: s.t2, wtree: s.t2,
      started_at: tRoStart, status: "in_progress", read_only: true, blocking_open: [], evidence_paths: [],
    });
    fs.writeFileSync(s.fx.ledgerPath(), JSON.stringify(ledA, null, 2) + "\n");

    const derA = deriveAuthoritativeConvergenceInput(s.fx.repoDir, s.fx.env, {
      summary: s.fx.readSummary(), ledger: s.fx.readLedger(), persistedState: null, priorStopLocked: false, nowMs: s.nowMs,
    });
    expect(derA.ok, !derA.ok ? derA.reason : "").toBe(true);
    expect(derA.input!.rounds.length).toBe(2);

    // Case B: Pass-3 read_only:true finalized and wrote a review-log row on the SAME (H2, T2) without parsed.read_only
    s.fx.appendReviewRow(mkVerifiedRow({ pass: 3, head: s.h2, tree: s.t2, ts: tRoEnd, findings: [], status: "clean" }));
    const ledB = s.fx.readLedger();
    ledB.rounds[ledB.rounds.length - 1]!.completed_at = tRoEnd;
    ledB.rounds[ledB.rounds.length - 1]!.status = "clean";
    fs.writeFileSync(s.fx.ledgerPath(), JSON.stringify(ledB, null, 2) + "\n");

    const derB = deriveAuthoritativeConvergenceInput(s.fx.repoDir, s.fx.env, {
      summary: s.fx.readSummary(), ledger: s.fx.readLedger(), persistedState: null, priorStopLocked: false, nowMs: s.nowMs,
    });
    expect(derB.ok, !derB.ok ? derB.reason : "").toBe(true);
    expect(derB.input!.rounds.length).toBe(2);

    const scanB = scanAuthoritativeReviewLog(s.fx.reviewLogPath(), s.fx.stateRoot, s.fx.repoDir, {
      readOnlyKeys: new Set([`${s.h2}:${s.t2}`]),
      fixKeys: new Set([`${s.h1}:${s.t1}`, `${s.h2}:${s.t2}`]),
      roWindowByKey: new Map([[`${s.h2}:${s.t2}`, { startMs: Date.parse(tRoStart) }]]),
    });
    expect(scanB.ok, scanB.reason).toBe(true);
    const sameHtRows = scanB.rounds.filter((r) => r.head === s.h2 && r.tree === s.t2);
    expect(sameHtRows.length).toBe(2);
    expect(sameHtRows[0]!.readOnly).toBe(false);
    expect(sameHtRows[1]!.readOnly).toBe(true);

    // Negative control: a pure read_only:true pass on a distinct commit (H3, T3) with no fix record stays readOnly:true
    const c3 = s.fx.commitFile("app.ts", "export const v = 3;\n", "r3 ro-only");
    s.fx.appendReviewRow(mkVerifiedRow({ pass: 4, head: c3.head, tree: c3.tree, ts: new Date(s.nowMs - 5_000).toISOString(), findings: [], status: "clean" }));
    const scanC = scanAuthoritativeReviewLog(s.fx.reviewLogPath(), s.fx.stateRoot, s.fx.repoDir, {
      readOnlyKeys: new Set([`${s.h2}:${s.t2}`, `${c3.head}:${c3.tree}`]),
      fixKeys: new Set([`${s.h1}:${s.t1}`, `${s.h2}:${s.t2}`]),
    });
    expect(scanC.ok, scanC.reason).toBe(true);
    expect(scanC.rounds.find((r) => r.head === c3.head && r.tree === c3.tree)?.readOnly).toBe(true);
  }, 30_000);

  test("T15 (Bug 3 — completed legacy pre-upgrade R1 rows via:null/absent + scalar findings:N + negative controls): reconciles & converges while rejecting incomplete/malformed rows", () => {
    const fx = makeParityRepo("feat/t15-legacy-r1-compat");
    const c1 = fx.commitFile("src.ts", "export const x = 1;\n", "r1");
    const c2 = fx.commitFile("src.ts", "export const x = 2;\n", "r2");
    const nowMs = Date.now();
    const t1 = new Date(nowMs - 240_000).toISOString();
    const t2 = new Date(nowMs - 60_000).toISOString();

    // Legacy pre-upgrade R1 row: via:null, scalar findings:4, no review_binding, no tree field
    fx.appendReviewRow({
      skill: "review", via: null, pass: 1, commit_full: c1.head,
      status: "issues_found", completed: true, findings: 4, timestamp: t1,
    });
    // Modern converging R2 row: via:"ship", 1 open high finding (4 -> 1)
    fx.appendReviewRow(mkVerifiedRow({
      pass: 2, head: c2.head, tree: c2.tree, ts: t2,
      findings: [{
        root_cause_id: "rc-modern-1", severity: "high", blocking: true, action: "open",
        path: "src.ts", line: 1, summary: "Remaining defect",
        evidence: { reproducer_type: "test_case", reference: "test/src.test.ts", revision_sha: c2.head },
      }],
    }));
    fs.mkdirSync(path.dirname(fx.ledgerPath()), { recursive: true });
    fs.writeFileSync(fx.ledgerPath(), JSON.stringify({
      v: 1, branch: fx.branch, slug: fx.slug, updated_at: t2,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: t1, status: "in_progress", blocking_open: [], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: t2, completed_at: t2, status: "issues_found", blocking_open: ["rc-modern-1"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");

    const sum = fx.readSummary();
    expect(sum.rounds).toBe(2);
    expect(sum.records[0]!.status).toBe("issues_found");

    const gate = evaluateLiveConvergenceGate(fx.repoDir, fx.env, { summary: sum, ledger: fx.readLedger(), nowMs });
    expect(gate.allowed, gate.reason).toBe(true);
    expect(gate.convergenceRound).toBe(3);

    // Negative controls: incomplete legacy row (completed:false), malformed scalar findings, and standalone non-ship row shadowing R2 fail closed
    expect(resolveAuthoritativeRowFindings({ status: "issues_found", findings: -1, via: null }, fx.stateRoot, fx.repoDir).ok).toBe(false);
    expect(resolveAuthoritativeRowFindings({ status: "issues_found", findings: 1.5, via: null }, fx.stateRoot, fx.repoDir).ok).toBe(false);
    expect(resolveAuthoritativeRowFindings({ status: "issues_found", findings: "4", via: null }, fx.stateRoot, fx.repoDir).ok).toBe(false);
    expect(resolveAuthoritativeRowFindings({ status: "issues_found", findings: 500, via: null }, fx.stateRoot, fx.repoDir).ok).toBe(false);
    expect(resolveAuthoritativeRowFindings({ status: "clean", findings: 0, issues_found: 2, via: null }, fx.stateRoot, fx.repoDir).ok).toBe(false);
    expect(resolveAuthoritativeRowFindings({ status: "clean", findings: 0, via: null }, fx.stateRoot, fx.repoDir)).toEqual({ ok: true, findings: [] });
    expect(resolveAuthoritativeRowFindings({ status: "clean", findings: 2, findings_fixed: 2, via: null }, fx.stateRoot, fx.repoDir)).toEqual({ ok: true, findings: [] });

    const fxInc = makeParityRepo("feat/t15-legacy-incomplete-neg");
    const ic1 = fxInc.commitFile("src.ts", "export const x = 1;\n", "r1");
    const ic2 = fxInc.commitFile("src.ts", "export const x = 2;\n", "r2");
    fxInc.appendReviewRow({ skill: "review", via: null, pass: 1, commit_full: ic1.head, status: "issues_found", completed: false, findings: 4, timestamp: t1 });
    fxInc.appendReviewRow(mkVerifiedRow({ pass: 2, head: ic2.head, tree: ic2.tree, ts: t2, findings: [{ root_cause_id: "rc-i", severity: "high", blocking: true, action: "open", path: "src.ts", line: 1, summary: "Open", evidence: { reproducer_type: "test_case", reference: "test/i.ts", revision_sha: ic2.head } }] }));
    fs.mkdirSync(path.dirname(fxInc.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxInc.ledgerPath(), JSON.stringify({
      v: 1, branch: fxInc.branch, slug: fxInc.slug, updated_at: t2,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: ic1.head, tree: ic1.tree, wtree: ic1.tree, started_at: t1, status: "in_progress", blocking_open: [], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: ic2.head, tree: ic2.tree, wtree: ic2.tree, started_at: t2, completed_at: t2, status: "issues_found", blocking_open: ["rc-i"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const derInc = deriveAuthoritativeConvergenceInput(fxInc.repoDir, fxInc.env, { summary: fxInc.readSummary(), ledger: fxInc.readLedger(), persistedState: null, priorStopLocked: false, nowMs });
    expect(derInc.ok).toBe(false);
  }, 30_000);

  test("T16 (Bug 4 — overnight pause active review duration vs explicit owner elapsed ceiling): 26h overnight pause with 30m active time continues; explicit 12h ceiling and 25h active work halt", () => {
    const fx = makeParityRepo("feat/t16-overnight-active-dur");
    const c1 = fx.commitFile("app.ts", "export const v = 11;\n", "r1");
    const c2 = fx.commitFile("app.ts", "export const v = 22;\n", "r2");
    const nowMs = Date.now();
    const r1Start = new Date(nowMs - 26 * 3600_000).toISOString();
    const r1End = new Date(nowMs - 26 * 3600_000 + 15 * 60_000).toISOString();
    const r2Start = new Date(nowMs - 20 * 60_000).toISOString();
    const r2End = new Date(nowMs - 5 * 60_000).toISOString();

    const r1Findings: FindingSpec[] = Array.from({ length: 4 }, (_, i) => ({
      root_cause_id: `rc-${i + 1}`, severity: "high", blocking: true, action: "open",
      path: "app.ts", line: 10 + i, summary: `Issue ${i + 1}`,
      evidence: { reproducer_type: "test_case", reference: `test/r1-${i}.ts`, revision_sha: c1.head },
    }));
    const r2Findings: FindingSpec[] = [
      ...r1Findings.slice(0, 3).map((f): FindingSpec => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/r2.ts", revision_sha: c2.head } })),
      { ...r1Findings[3]!, severity: "medium", evidence: { reproducer_type: "test_case", reference: "test/r2.ts", revision_sha: c2.head } },
    ];
    fx.appendReviewRow(mkVerifiedRow({ pass: 1, head: c1.head, tree: c1.tree, ts: r1End, findings: r1Findings }));
    fx.appendReviewRow(mkVerifiedRow({ pass: 2, head: c2.head, tree: c2.tree, ts: r2End, findings: r2Findings }));
    fs.mkdirSync(path.dirname(fx.ledgerPath()), { recursive: true });
    fs.writeFileSync(fx.ledgerPath(), JSON.stringify({
      v: 1, branch: fx.branch, slug: fx.slug, updated_at: r2End,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: r1Start, completed_at: r1End, status: "issues_found", blocking_open: ["rc-1"], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: r2Start, completed_at: r2End, status: "issues_found", blocking_open: ["rc-4"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");

    const sum = fx.readSummary();
    const led = fx.readLedger();
    const der = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, { summary: sum, ledger: led, persistedState: null, priorStopLocked: false, nowMs });
    expect(der.ok, !der.ok ? der.reason : "").toBe(true);
    expect(der.input!.lineage.current_pr_elapsed_wall_seconds).toBe(1800);
    const gate = evaluateLiveConvergenceGate(fx.repoDir, fx.env, { summary: sum, ledger: led, nowMs });
    expect(gate.allowed, gate.reason).toBe(true);
    expect(gate.convergenceRound).toBe(3);
    expect(checkActiveConvergenceGuard(fx.repoDir, fx.env, { summary: sum, ledger: led, effectiveRound: 3, cleanUnchangedTree: true, nowMs }).allowed).toBe(true);

    // Negative controls: explicit owner elapsed ceiling (env OR persisted pilot_config) still enforces wall-clock ceiling; invalid env fails closed
    const gateEnv12 = evaluateLiveConvergenceGate(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "12" }, { summary: sum, ledger: led, nowMs });
    expect(gateEnv12.allowed).toBe(false);
    expect(gateEnv12.decision?.decision).toBe("stop_objective_elapsed_ceiling");
    expect(checkActiveConvergenceGuard(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "12" }, { summary: sum, ledger: led, effectiveRound: 3, cleanUnchangedTree: true, nowMs }).allowed).toBe(false);
    expect(checkActiveConvergenceGuard(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "bogus" }, { summary: sum, ledger: led, effectiveRound: 3, cleanUnchangedTree: true, nowMs }).allowed).toBe(false);

    const stateFile = convergenceStatePath(fx.env, fx.slug, fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ pilot_config: { max_cumulative_elapsed_hours: 12 } }) + "\n");
    const gateCfg12 = evaluateLiveConvergenceGate(fx.repoDir, fx.env, { summary: sum, ledger: led, nowMs });
    expect(gateCfg12.allowed).toBe(false);
    expect(gateCfg12.decision?.decision).toBe("stop_objective_elapsed_ceiling");
    fs.rmSync(stateFile, { force: true });

    // Default config: genuine active execution >= 24h (25h) stays observational and continues; explicit 24h caller cap still halts
    const longLed = structuredClone(led);
    longLed.rounds[0]!.started_at = new Date(nowMs - 30 * 3600_000).toISOString();
    longLed.rounds[0]!.completed_at = new Date(nowMs - 17 * 3600_000).toISOString();
    longLed.rounds[1]!.started_at = new Date(nowMs - 13 * 3600_000).toISOString();
    longLed.rounds[1]!.completed_at = new Date(nowMs - 1 * 3600_000).toISOString();
    const longSum = { ...sum, records: longLed.rounds };
    const gateLongDefault = evaluateLiveConvergenceGate(fx.repoDir, fx.env, { summary: longSum, ledger: longLed, nowMs });
    expect(gateLongDefault.allowed).toBe(true);
    expect(gateLongDefault.decision?.objective_totals.objective_elapsed_hours).toBeGreaterThanOrEqual(24);
    const gateLongExplicit = evaluateLiveConvergenceGate(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "24" }, { summary: longSum, ledger: longLed, nowMs });
    expect(gateLongExplicit.allowed).toBe(false);
    expect(gateLongExplicit.decision?.decision).toBe("stop_objective_elapsed_ceiling");
  }, 30_000);

  test("T17 (Bug 5 + critical-blocker invariant — same-tier high falling severity permits continue; newly discovered CRITICAL stays independently blocking for can_ship; real escalation halts)", () => {
    const h1 = "1".repeat(40), h2 = "2".repeat(40);
    const t1 = "a".repeat(40), t2 = "b".repeat(40);
    const mkF = (id: string, rc: string, sev: "critical" | "high" | "medium" | "low", st: "open" | "verified_closed", rev: string): Finding => ({
      finding_id: id, root_cause_id: rc, classification: "substantive_blocker", severity: sev, status: st, is_regression: false,
      evidence: { revision_sha: rev, reproducer_type: "failing_regression_test", reproducer_ref: `test/${rc}.test.ts`, verification_receipt: `ok:${rc}` },
    });
    const baseEval = (r1: Finding[], r2: Finding[]): DecisionPointInput => ({
      schema_version: CONVERGENCE_SCHEMA_VERSION_V2,
      decision_timestamp_utc: "2026-12-16T12:00:00Z",
      current_head_sha: h2, current_tree_sha: t2,
      lineage: {
        objective_id: "obj-t17", owner_captain: "captain-ops", current_pr_ref: "demo/repo#17", supersedes_ref: null,
        objective_started_at_utc: "2026-12-16T11:00:00Z", current_pr_elapsed_wall_seconds: 1200,
        current_pr_review_cost_usd: 10, current_pr_implementation_cost_usd: 5, predecessor_attempts: [],
        material_redesign_declared: false, material_redesign_rationale: null, architectural_delta_summary: null,
        inherited_reproducers: [], prior_r171_stop_locked: false,
      },
      rounds: [
        { round_number: 1, pr_ref: "demo/repo#17", evaluated_head_sha: h1, evaluated_tree_sha: t1, evaluated_at_utc: "2026-12-16T11:15:00Z", scope_drift_detected: false, findings: r1 },
        { round_number: 2, pr_ref: "demo/repo#17", evaluated_head_sha: h2, evaluated_tree_sha: t2, evaluated_at_utc: "2026-12-16T11:45:00Z", scope_drift_detected: false, findings: r2 },
      ],
      captain_authorization: null,
      ship_gates: { mandatory_reviews_complete: true, exact_final_code_verified: true, required_ci_green: true, hard_holds_clear: true, native_decisions_clear: true },
      pilot_config: buildPilotPolicyConfig(),
    });

    // (a) Falling aggregate severity: 4 high -> 3 high closed + 1 existing high + 1 new same-tier high (open 4->2, weighted 12->6, max_rank 3->3)
    const r1FourHigh = [1, 2, 3, 4].map((n) => mkF(`r1-${n}`, `rc-h${n}`, "high", "open", h1));
    const r2FallingSameTier = [
      mkF("r2-c1", "rc-h1", "high", "verified_closed", h2),
      mkF("r2-c2", "rc-h2", "high", "verified_closed", h2),
      mkF("r2-c3", "rc-h3", "high", "verified_closed", h2),
      mkF("r2-o4", "rc-h4", "high", "open", h2),
      mkF("r2-new5", "rc-h5", "high", "open", h2),
    ];
    const resSameTier = evaluateConvergence(baseEval(r1FourHigh, r2FallingSameTier));
    expect(resSameTier.allow_continue).toBe(true);
    expect(resSameTier.can_ship).toBe(false);
    expect(resSameTier.decision).toBe("allow_converging_continue");
    expect(resSameTier.gate_results.falling_severity).toBe(true);

    // (b) Critical-blocker invariant: newly discovered CRITICAL defect remains independently blocking for can_ship & allow_continue even when aggregate count/weight fell (4 high -> 1 critical)
    const r2NewCrit = [
      ...[1, 2, 3, 4].map((n) => mkF(`r2-c${n}`, `rc-h${n}`, "high", "verified_closed", h2)),
      mkF("r2-crit", "rc-crit-1", "critical", "open", h2),
    ];
    const resCrit = evaluateConvergence(baseEval(r1FourHigh, r2NewCrit));
    expect(resCrit.allow_continue).toBe(false);
    expect(resCrit.can_ship).toBe(false);
    expect(resCrit.decision).toBe("stop_critical_defect");
    expect(resCrit.gate_results.zero_unresolved_critical).toBe(false);
    expect(resCrit.gate_results.falling_severity).toBe(false);

    // Advisory signal 1: severity tier escalation (4 medium -> 4 closed + 1 new high) emits non-blocking advisory while keeping can_ship=false
    const r1FourMed = [1, 2, 3, 4].map((n) => mkF(`m1-${n}`, `rc-m${n}`, "medium", "open", h1));
    const r2EscHigh = [
      mkF("m2-c1", "rc-m1", "medium", "verified_closed", h2),
      mkF("m2-c2", "rc-m2", "medium", "verified_closed", h2),
      mkF("m2-c3", "rc-m3", "medium", "verified_closed", h2),
      mkF("m2-c4", "rc-m4", "medium", "verified_closed", h2),
      mkF("m2-new-h", "rc-new-h", "high", "open", h2),
    ];
    const resEsc = evaluateConvergence(baseEval(r1FourMed, r2EscHigh));
    expect(resEsc.allow_continue).toBe(true);
    expect(resEsc.can_ship).toBe(false);
    expect(resEsc.gate_results.falling_severity).toBe(false);
    expect(resEsc.advisory_signals).toContain("severity_not_falling");

    // Advisory signal 2: flat/rising weightedSeverity (1 high + 3 low -> 3 low closed + 1 existing high + 1 new high) emits non-blocking advisory
    const r1Flat = [mkF("f1-h", "rc-fh", "high", "open", h1), mkF("f1-l1", "rc-fl1", "low", "open", h1), mkF("f1-l2", "rc-fl2", "low", "open", h1), mkF("f1-l3", "rc-fl3", "low", "open", h1)];
    const r2Flat = [mkF("f2-h", "rc-fh", "high", "open", h2), mkF("f2-c1", "rc-fl1", "low", "verified_closed", h2), mkF("f2-c2", "rc-fl2", "low", "verified_closed", h2), mkF("f2-c3", "rc-fl3", "low", "verified_closed", h2), mkF("f2-nh", "rc-fnh", "high", "open", h2)];
    const resFlat = evaluateConvergence(baseEval(r1Flat, r2Flat));
    expect(resFlat.allow_continue).toBe(true);
    expect(resFlat.can_ship).toBe(false);
    expect(resFlat.gate_results.falling_severity).toBe(false);
    expect(resFlat.advisory_signals).toContain("severity_not_falling");
  });

  test("T18 (Bugs 6 & 9 — descendant read_only_review past prior-commit blockers and echoed cap-refusal stop + negative controls)", () => {
    const s = seedConvergingTwoRounds("feat/t18-descendant-readonly");
    const fixed2Env = { ...s.fx.env, GSTACK_CONVERGENCE_DISABLED: "1" };
    // Same-head H2 has unresolved blockers -> authorized read_only_review on H2 is never admitted as read-only-verify, and the retired disable switch changes nothing (negative control 1)
    const authH2 = spawnSync("bun", [...bunIsolationArgs(), APPROVALS_BIN, "add", "--ask", "read-only verify", "--words", "approve read-only h2", "--by", "Maintainer", "--scope", `read_only_review ${s.h2}`, "--outcome", "approved"], { cwd: s.fx.repoDir, env: s.fx.env, encoding: "utf8", timeout: 30_000 });
    expect(authH2.status, String(authH2.stdout) + String(authH2.stderr)).toBe(0);
    const gateSameHeadFixed2 = branchRounds.evaluateDispatchGate(s.fx.repoDir, fixed2Env, { base: "main", kind: "pass", nextStep: "full", readOnly: true });
    expect(gateSameHeadFixed2?.mode).not.toBe("read-only-verify");
    const gateSameHeadConv = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, { base: "main", kind: "pass", nextStep: "full", readOnly: true });
    expect(gateSameHeadConv?.mode).not.toBe("read-only-verify");
    expect(gateSameHeadFixed2?.allowed).toBe(gateSameHeadConv?.allowed);
    expect(gateSameHeadFixed2?.mode).toBe(gateSameHeadConv?.mode);

    // Advance to descendant fix commit H3 (clean tree, zero same-head findings)
    const c3 = s.fx.commitFile("app.ts", "export const v = 33;\n", "r3 fix prior blockers");
    // Pre-approval reversible cap-refusal stop at H3 echoing H2's prior-head blockers (Bug 9!)
    branchRounds.recordCapRefusal(s.fx.repoDir, fixed2Env, { reason: "PR_ROUND_CAP: review_cap_mode=fixed2" });
    const ledEcho = s.fx.readLedger();
    expect(ledEcho.stops.at(-1)?.head).toBe(c3.head);
    expect(ledEcho.stops.at(-1)?.unresolved_blockers.length).toBeGreaterThan(0);

    // Owner approves read_only_review <H3> -> admitted as read-only-verify despite H2 blockers & echoed cap-refusal at H3!
    const authH3 = spawnSync("bun", [...bunIsolationArgs(), APPROVALS_BIN, "add", "--ask", "read-only verify", "--words", "approve read-only h3", "--by", "Maintainer", "--scope", `read_only_review ${c3.head}`, "--outcome", "approved"], { cwd: s.fx.repoDir, env: s.fx.env, encoding: "utf8", timeout: 30_000 });
    expect(authH3.status, String(authH3.stdout) + String(authH3.stderr)).toBe(0);
    const gateDesc = branchRounds.evaluateDispatchGate(s.fx.repoDir, fixed2Env, { base: "main", kind: "pass", nextStep: "full", readOnly: true });
    expect(gateDesc?.allowed, gateDesc?.reason).toBe(true);
    expect(gateDesc?.mode).toBe("read-only-verify");

    // Negative control 2: a stop at H3 introducing a fresh non-ancestor blocker stays blocked when it names a real reason; a count-only one does not
    const ledFresh = s.fx.readLedger();
    ledFresh.stops.at(-1)!.unresolved_blockers.push("app.ts:99:fresh-h3-blocker");
    fs.writeFileSync(s.fx.ledgerPath(), JSON.stringify(ledFresh, null, 2) + "\n");
    const gateFreshCountOnly = branchRounds.evaluateDispatchGate(s.fx.repoDir, fixed2Env, { base: "main", kind: "pass", nextStep: "full", readOnly: true });
    expect(gateFreshCountOnly?.allowed, gateFreshCountOnly?.reason).toBe(true);
    ledFresh.stops.at(-1)!.reason = "PR_ROUND_CAP: convergence stopped (stop_captain_rescope: material_scope_drift)";
    fs.writeFileSync(s.fx.ledgerPath(), JSON.stringify(ledFresh, null, 2) + "\n");
    expect(branchRounds.evaluateDispatchGate(s.fx.repoDir, fixed2Env, { base: "main", kind: "pass", nextStep: "full", readOnly: true })?.allowed).toBe(false);

    // Negative control 3: genuine same-head review finding on H3 stays blocked
    const ledSame = s.fx.readLedger();
    ledSame.stops = [];
    ledSame.rounds.push({ id: "r3-finding", round_kind: "full", source: "dispatch", head: c3.head, tree: c3.tree, wtree: c3.tree, started_at: new Date().toISOString(), completed_at: new Date().toISOString(), status: "issues_found", blocking_open: ["app.ts:5:same-h3"], evidence_paths: [] });
    fs.writeFileSync(s.fx.ledgerPath(), JSON.stringify(ledSame, null, 2) + "\n");
    expect(branchRounds.evaluateDispatchGate(s.fx.repoDir, fixed2Env, { base: "main", kind: "pass", nextStep: "full", readOnly: true })?.allowed).toBe(false);
  }, 30_000);

  test("T19 (Bug 7 — clean Step 11 voice row with informational>0 and findings:[] + blocking negative controls)", () => {
    const s = seedConvergingTwoRounds("feat/t19-clean-informational-voice");
    expect(resolveAuthoritativeRowFindings({
      status: "clean", issues_found: 0, critical: 0, informational: 12, findings: [],
    }, s.fx.stateRoot, s.fx.repoDir)).toEqual({ ok: true, findings: [] });

    // Live Step 11 outside-voice row with status:"clean", informational:12, findings:[] passes scan & gate cleanly
    s.fx.appendReviewRow({
      skill: "codex-review", via: "ship", pass: 2, commit_full: s.h2, tree: s.t2,
      status: "clean", completed: true, issues_found: 0, critical: 0, informational: 12, findings: [],
      source: "codex", phase: "adversarial", outside_provider: "codex", outside_status: "completed",
      review_binding: { state: "verified", start_wtree: s.t2, end_wtree: s.t2 }, timestamp: new Date(s.nowMs - 20_000).toISOString(),
    });
    const gate = evaluateLiveConvergenceGate(s.fx.repoDir, s.fx.env, { summary: s.fx.readSummary(), ledger: s.fx.readLedger(), nowMs: s.nowMs });
    expect(gate.allowed, gate.reason).toBe(true);
    expect(gate.convergenceRound).toBe(3);

    // Negative controls: non-zero blocking/open/critical/total counts or non-clean status with empty findings still fail closed
    for (const bad of [
      { status: "clean", issues_found: 1, informational: 0, findings: [] },
      { status: "clean", critical: 1, informational: 0, findings: [] },
      { status: "clean", findings_open: 1, informational: 0, findings: [] },
      { status: "clean", blocking_count: 1, informational: 0, findings: [] },
      { status: "issues_found", issues_found: 0, informational: 12, findings: [] },
    ]) {
      const res = resolveAuthoritativeRowFindings(bad, s.fx.stateRoot, s.fx.repoDir);
      expect(res.ok, JSON.stringify(bad)).toBe(false);
      if (!res.ok) expect(res.reason).toBe("review_row_missing_findings_payload");
    }
  }, 30_000);
  test("T20 (Catch #11 — matched-voice trend on panel expansion vs same-voice churn, R2->R3 continuity, live review-log E2E & safety controls)", () => {
    const h1 = "1".repeat(40), h2 = "2".repeat(40), h3 = "3".repeat(40);
    const t1 = "a".repeat(40), t2 = "b".repeat(40), t3 = "c".repeat(40);
    const mkF = (id: string, rc: string, sev: "critical" | "high" | "medium" | "low", st: "open" | "verified_closed" | "new_regression", rev: string, opts?: { voice?: string; reg?: boolean }): Finding => ({
      finding_id: id, root_cause_id: rc, classification: "substantive_blocker", severity: sev, status: st, is_regression: opts?.reg ?? st === "new_regression",
      ...(opts?.voice ? { voice_class: opts.voice } : {}),
      evidence: { revision_sha: rev, reproducer_type: "failing_regression_test", reproducer_ref: `test/${rc}.test.ts`, verification_receipt: `ok:${rc}` },
    });
    const mkEval = (rounds: DecisionPointInput["rounds"]): DecisionPointInput => {
      const last = rounds[rounds.length - 1]!;
      return {
        schema_version: CONVERGENCE_SCHEMA_VERSION_V2,
        decision_timestamp_utc: "2026-12-16T12:30:00Z",
        current_head_sha: last.evaluated_head_sha,
        current_tree_sha: last.evaluated_tree_sha ?? null,
        lineage: {
          objective_id: "obj-t20", owner_captain: "captain-ops", current_pr_ref: "demo/repo#20", supersedes_ref: null,
          objective_started_at_utc: "2026-12-16T11:00:00Z", current_pr_elapsed_wall_seconds: 1200,
          current_pr_review_cost_usd: 12, current_pr_implementation_cost_usd: 6, predecessor_attempts: [],
          material_redesign_declared: false, material_redesign_rationale: null, architectural_delta_summary: null,
          inherited_reproducers: [], prior_r171_stop_locked: false,
        },
        rounds,
        captain_authorization: null,
        ship_gates: { mandatory_reviews_complete: true, exact_final_code_verified: true, required_ci_green: true, hard_holds_clear: true, native_decisions_clear: true },
        pilot_config: buildPilotPolicyConfig(),
      };
    };

    // Case (a): R1 Step-9 only (7 high, w=21) -> R2 closes 7/7, Step-9 falls 7->4 (w=12), first-time Step-11 (adversarial-native 2 + targeted 2) adds 4 (total 8, w=24)
    const r1Step9 = Array.from({ length: 7 }, (_, i) => mkF(`r1-${i + 1}`, `rc-s9-${i + 1}`, "high", "open", h1));
    const r2Expanded = [
      ...Array.from({ length: 7 }, (_, i) => mkF(`r2-c${i + 1}`, `rc-s9-${i + 1}`, "high", "verified_closed", h2)),
      ...Array.from({ length: 4 }, (_, i) => mkF(`r2-s9-${i + 1}`, `rc-s9-new-${i + 1}`, "high", "open", h2)),
      mkF("r2-adv-1", "rc-adv-1", "high", "open", h2, { voice: "adversarial-native" }),
      mkF("r2-adv-2", "rc-adv-2", "high", "open", h2, { voice: "adversarial-native" }),
      mkF("r2-tgt-1", "rc-tgt-1", "high", "open", h2, { voice: "targeted" }),
      mkF("r2-tgt-2", "rc-tgt-2", "high", "open", h2, { voice: "targeted" }),
    ];
    const r1Snap = { round_number: 1, pr_ref: "demo/repo#20", evaluated_head_sha: h1, evaluated_tree_sha: t1, evaluated_at_utc: "2026-12-16T11:15:00Z", review_roles_completed: ["specialist", "red-team"], scope_drift_detected: false, findings: r1Step9 };
    const r2Snap = { round_number: 2, pr_ref: "demo/repo#20", evaluated_head_sha: h2, evaluated_tree_sha: t2, evaluated_at_utc: "2026-12-16T11:45:00Z", review_roles_completed: ["specialist", "red-team", "adversarial-native", "targeted"], scope_drift_detected: false, findings: r2Expanded };
    const resPanel = evaluateConvergence(mkEval([r1Snap, r2Snap]));
    expect(resPanel.allow_continue).toBe(true);
    expect(resPanel.can_ship).toBe(false);
    expect(resPanel.decision).toBe("allow_converging_continue");
    expect(resPanel.next_allowed_round).toBe(3);
    expect(resPanel.gate_results.closures_gt_new_substantive).toBe(true);
    expect(resPanel.gate_results.falling_severity).toBe(true);
    // All 8 open findings (4 Step-9 + 4 Step-11) stay tracked as open blockers
    expect(resPanel.dedup_summary.deduped_open_substantive_count).toBe(8);

    // Case (a2): R2 -> R3 continuity — adversarial-native and targeted ran in R2, so in R3 they ARE matched and their new findings count against the trend!
    const r3Churning = [
      ...["rc-s9-new-1", "rc-s9-new-2", "rc-s9-new-3", "rc-s9-new-4", "rc-adv-1", "rc-adv-2", "rc-tgt-1", "rc-tgt-2"].map((rc, i) => mkF(`r3-c${i}`, rc, "high", "verified_closed", h3)),
      ...Array.from({ length: 5 }, (_, i) => mkF(`r3-adv-n${i}`, `rc-r3-adv-${i}`, "high", "open", h3, { voice: "adversarial-native" })),
      ...Array.from({ length: 4 }, (_, i) => mkF(`r3-tgt-n${i}`, `rc-r3-tgt-${i}`, "high", "open", h3, { voice: "targeted" })),
    ];
    const r3Snap = { round_number: 3, pr_ref: "demo/repo#20", evaluated_head_sha: h3, evaluated_tree_sha: t3, evaluated_at_utc: "2026-12-16T12:15:00Z", review_roles_completed: ["specialist", "red-team", "adversarial-native", "targeted"], scope_drift_detected: false, findings: r3Churning };
    const resR3Churn = evaluateConvergence(mkEval([r1Snap, r2Snap, r3Snap]));
    expect(resR3Churn.allow_continue).toBe(true);
    expect(resR3Churn.can_ship).toBe(false);
    expect(resR3Churn.decision).toBe("allow_converging_continue");
    expect(resR3Churn.gate_results.closures_gt_new_substantive).toBe(false);

    // Case (b): Same voices expanding 6 -> 11 STILL count against the trend, which is reported and no longer stops the review
    const r1Six = Array.from({ length: 6 }, (_, i) => mkF(`b1-${i + 1}`, `rc-b-${i + 1}`, "high", "open", h1));
    const r2Eleven = [
      ...Array.from({ length: 6 }, (_, i) => mkF(`b2-c${i + 1}`, `rc-b-${i + 1}`, "high", "verified_closed", h2)),
      ...Array.from({ length: 11 }, (_, i) => mkF(`b2-n${i + 1}`, `rc-b-new-${i + 1}`, "high", "open", h2)),
    ];
    const resSameVoices = evaluateConvergence(mkEval([
      { ...r1Snap, findings: r1Six },
      { ...r2Snap, review_roles_completed: ["specialist", "red-team"], findings: r2Eleven },
    ]));
    expect(resSameVoices.allow_continue).toBe(true);
    expect(resSameVoices.can_ship).toBe(false);
    expect(resSameVoices.decision).toBe("allow_converging_continue");
    expect(resSameVoices.gate_results.closures_gt_new_substantive).toBe(false);
    expect(resSameVoices.stop_reasons).toEqual([]);
    expect(resSameVoices.advisory_signals).toContain("severity_not_falling");

    // Case (c): Safety controls — a critical defect still halts; a prior-clean voice, custom voice name and omitted roles still count against the trend; serious regression surfaces advisory while keeping can_ship=false
    const resFirstTimeCrit = evaluateConvergence(mkEval([
      r1Snap,
      { ...r2Snap, findings: [...r2Expanded.slice(0, 11), mkF("r2-adv-crit", "rc-adv-crit", "critical", "open", h2, { voice: "adversarial-native" })] },
    ]));
    expect(resFirstTimeCrit.allow_continue).toBe(false);
    expect(resFirstTimeCrit.can_ship).toBe(false);
    expect(resFirstTimeCrit.decision).toBe("stop_critical_defect");

    const resFirstTimeReg = evaluateConvergence(mkEval([
      r1Snap,
      { ...r2Snap, findings: [...r2Expanded.slice(0, 11), mkF("r2-adv-reg", "rc-adv-reg", "high", "new_regression", h2, { voice: "adversarial-native", reg: true })] },
    ]));
    expect(resFirstTimeReg.allow_continue).toBe(true);
    expect(resFirstTimeReg.can_ship).toBe(false);
    expect(resFirstTimeReg.advisory_signals).toContain("serious_regression_detected");

    // Voice already ran cleanly in R1 -> NOT first-time in R2 -> 7 -> 8 counts against the trend
    const resAlreadyRan = evaluateConvergence(mkEval([
      { ...r1Snap, review_roles_completed: ["specialist", "red-team", "adversarial-native", "targeted"] },
      r2Snap,
    ]));
    expect(resAlreadyRan.allow_continue).toBe(true);
    expect(resAlreadyRan.can_ship).toBe(false);
    expect(resAlreadyRan.decision).toBe("allow_converging_continue");
    expect(resAlreadyRan.gate_results.closures_gt_new_substantive).toBe(false);

    // Forged arbitrary voice name normalizes to step9 -> cannot bypass trend
    const resForgedVoice = evaluateConvergence(mkEval([
      r1Snap,
      { ...r2Snap, findings: r2Expanded.map((f) => f.voice_class ? { ...f, voice_class: "custom-made-up-voice" } : f) },
    ]));
    expect(resForgedVoice.allow_continue).toBe(true);
    expect(resForgedVoice.can_ship).toBe(false);
    expect(resForgedVoice.decision).toBe("allow_converging_continue");
    expect(resForgedVoice.gate_results.closures_gt_new_substantive).toBe(false);

    // Omitting review_roles_completed on R1 grants no first-time credit -> counts against the trend
    const { review_roles_completed: _omit, ...r1NoRoles } = r1Snap;
    const resOmitRoles = evaluateConvergence(mkEval([r1NoRoles, r2Snap]));
    expect(resOmitRoles.allow_continue).toBe(true);
    expect(resOmitRoles.can_ship).toBe(false);
    expect(resOmitRoles.decision).toBe("allow_converging_continue");
    expect(resOmitRoles.gate_results.closures_gt_new_substantive).toBe(false);

    // Live review-log.jsonl E2E: R1 Step-9 (7 high) -> R2 Step-9 (4 high, 7/7 closed) + edge-case-audit (2 high) + targeted inline (2 high) -> continues to R3!
    const fx = makeParityRepo("feat/t20-live-panel-expansion");
    const c1 = fx.commitFile("core.ts", "export const x = 1;\n", "r1");
    const c2 = fx.commitFile("core.ts", "export const x = 2;\n", "r2");
    const nowMs = Date.now();
    const t1Iso = new Date(nowMs - 120_000).toISOString();
    const t2Iso = new Date(nowMs - 30_000).toISOString();
    const mkLogF = (rc: string, rev: string, opts?: { closed?: boolean; raised_by?: string }): FindingSpec => ({
      root_cause_id: rc, severity: "high", blocking: true,
      action: opts?.closed ? "closed" : "open",
      ...(opts?.closed ? { status: "verified_closed" as const } : {}),
      ...(opts?.raised_by ? { raised_by: opts.raised_by } : {}),
      path: "core.ts", line: 1, summary: `Finding ${rc}`,
      evidence: { reproducer_type: "test_case", reference: `test/${rc}.ts`, revision_sha: rev },
    });
    fx.appendReviewRow(mkVerifiedRow({
      pass: 1, head: c1.head, tree: c1.tree, ts: t1Iso,
      findings: Array.from({ length: 7 }, (_, i) => mkLogF(`live-r1-${i + 1}`, c1.head, { raised_by: "security" })),
    }));
    fx.appendReviewRow(mkVerifiedRow({
      pass: 2, head: c2.head, tree: c2.tree, ts: t2Iso,
      findings: [
        ...Array.from({ length: 7 }, (_, i) => mkLogF(`live-r1-${i + 1}`, c2.head, { closed: true, raised_by: "security" })),
        ...Array.from({ length: 4 }, (_, i) => mkLogF(`live-r2-s9-${i + 1}`, c2.head, { raised_by: "red-team" })),
        mkLogF("live-r2-tgt-1", c2.head, { raised_by: "targeted" }),
        mkLogF("live-r2-tgt-2", c2.head, { raised_by: "targeted" }),
      ],
    }));
    fx.appendReviewRow({
      skill: "edge-case-audit", via: "ship", pass: 2, commit_full: c2.head, tree: c2.tree,
      status: "issues_found", completed: true, source: "in-host", phase: "adversarial",
      review_binding: { state: "verified", start_wtree: c2.tree, end_wtree: c2.tree },
      timestamp: new Date(nowMs - 25_000).toISOString(),
      findings: [
        mkLogF("live-r2-adv-1", c2.head),
        mkLogF("live-r2-adv-2", c2.head),
      ],
    });
    fs.mkdirSync(path.dirname(fx.ledgerPath()), { recursive: true });
    fs.writeFileSync(fx.ledgerPath(), JSON.stringify({
      v: 1, branch: fx.branch, slug: fx.slug, updated_at: t2Iso,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: new Date(nowMs - 150_000).toISOString(), completed_at: t1Iso, status: "issues_found", blocking_open: ["live-r1-1"], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: new Date(nowMs - 60_000).toISOString(), completed_at: t2Iso, status: "issues_found", blocking_open: ["live-r2-s9-1", "live-r2-adv-1", "live-r2-tgt-1"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");

    const liveGate = evaluateLiveConvergenceGate(fx.repoDir, fx.env, { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs });
    expect(liveGate.allowed, liveGate.reason).toBe(true);
    expect(liveGate.convergenceRound).toBe(3);
    expect(liveGate.decision?.allow_continue).toBe(true);
    expect(liveGate.decision?.can_ship).toBe(false);
    expect(liveGate.decision?.dedup_summary.deduped_open_substantive_count).toBe(8);
  }, 30_000);
  test("T21 (Catch #13 + scalar critical-count & mixed chronological legacy order): clean scalar Step-11 rows return [], non-clean scalar review preserves critical, non-clean scalar voice fails closed, and mixed [ship R1, legacy R2, ship R3] stays ordered", () => {
    const fx = makeParityRepo("feat/t21-clean-scalar-and-order");
    const c1 = fx.commitFile("m.ts", "export const m = 1;\n", "r1");
    const c2 = fx.commitFile("m.ts", "export const m = 2;\n", "r2");
    const c3 = fx.commitFile("m.ts", "export const m = 3;\n", "r3");
    const nowMs = Date.now();

    // Intentional clean-scalar contract (Catch #13): Step-11 adversarial-review / edge-case-audit / review rows often
    // emit integer informational counts (findings: N > 0) alongside status="clean"|"passed" (or status="completed" with
    // gate="passed"|converged=true) and ZERO blocking/critical/open/total claims. Those rows MUST resolve to { ok: true, findings: [] }
    // (0 open blockers); any non-clean status or positive critical/open/total claim still fails closed below.
    for (const cleanRow of [
      { skill: "adversarial-review", via: "ship", status: "clean", findings: 4, critical: 0 },
      { skill: "edge-case-audit", via: "ship", status: "passed", findings: 3 },
      { skill: "adversarial-review", via: "ship", status: "completed", gate: "passed", findings: 5 },
      { skill: "review", via: "ship", status: "completed", converged: true, findings: 2 },
    ]) {
      expect(resolveAuthoritativeRowFindings(cleanRow, fx.stateRoot, fx.repoDir), JSON.stringify(cleanRow)).toEqual({ ok: true, findings: [] });
    }

    // Catch #13 Case 2: non-clean legacy review row with status="issues_found", findings=4 synthesizes 4 open blockers
    const nonCleanRes = resolveAuthoritativeRowFindings({ skill: "review", via: null, status: "issues_found", findings: 4 }, fx.stateRoot, fx.repoDir);
    expect(nonCleanRes.ok).toBe(true);
    if (nonCleanRes.ok) {
      expect(nonCleanRes.findings.length).toBe(4);
      expect(nonCleanRes.findings.every((f) => f.severity === "high" && f.blocking === true && f.status === "open")).toBe(true);
    }

    // Capy Finding #1: non-clean codex-review scalar row with critical=1 MUST fail closed (never downgrade critical->high);
    // legacy review row with findings=2, critical=1 preserves 1 critical + 1 high (and fails closed if critical > openCount)
    const badVoiceScalar = resolveAuthoritativeRowFindings({ skill: "codex-review", via: "ship", status: "issues_found", findings: 1, critical: 1 }, fx.stateRoot, fx.repoDir);
    expect(badVoiceScalar.ok).toBe(false);
    if (!badVoiceScalar.ok) expect(badVoiceScalar.reason).toBe("review_row_missing_findings_payload");

    const cleanWithCrit = resolveAuthoritativeRowFindings({ skill: "adversarial-review", via: "ship", status: "clean", findings: 4, critical: 1 }, fx.stateRoot, fx.repoDir);
    expect(cleanWithCrit.ok).toBe(false);

    const legacyCritRes = resolveAuthoritativeRowFindings({ skill: "review", via: null, status: "issues_found", findings: 2, critical: 1 }, fx.stateRoot, fx.repoDir);
    expect(legacyCritRes.ok).toBe(true);
    if (legacyCritRes.ok) {
      expect(legacyCritRes.findings.map((f) => f.severity)).toEqual(["critical", "high"]);
    }
    expect(resolveAuthoritativeRowFindings({ skill: "review", via: null, status: "issues_found", findings: 1, critical: 2 }, fx.stateRoot, fx.repoDir).ok).toBe(false);

    // Capy Finding #2: mixed chronological log [ship R1 (c1), legacy null-via R2 (c2), ship R3 (c3)] + clean Step-11 scalar row on c3 reconciles cleanly in order!
    const t1 = new Date(nowMs - 180_000).toISOString();
    const t2 = new Date(nowMs - 120_000).toISOString();
    const t3 = new Date(nowMs - 30_000).toISOString();
    fx.appendReviewRow(mkVerifiedRow({
      pass: 1, head: c1.head, tree: c1.tree, ts: t1,
      findings: Array.from({ length: 4 }, (_, i) => ({
        root_cause_id: `r1-rc-${i + 1}`, severity: "high", blocking: true, action: "open",
        path: "m.ts", line: i + 1, evidence: { reproducer_type: "test_case", reference: `test/m${i}.ts`, revision_sha: c1.head },
      })),
    }));
    // Legacy null-via R2 in the middle of the log (scalar findings: 2 -> 2 open blockers, closing 4 R1 blockers implicitly on m.ts)
    fx.appendReviewRow({
      skill: "review", via: null, commit: c2.head, status: "issues_found", completed: true, findings: 2, timestamp: t2,
    });
    // Ship R3 on c3 closing the 2 legacy blockers and leaving 1 medium open blocker + clean Step-11 scalar informational row (findings: 4)
    fx.appendReviewRow(mkVerifiedRow({
      pass: 3, head: c3.head, tree: c3.tree, ts: t3,
      findings: [{
        root_cause_id: "r3-med-1", severity: "medium", blocking: true, action: "open",
        path: "m.ts", line: 9, evidence: { reproducer_type: "test_case", reference: "test/m3.ts", revision_sha: c3.head },
      }],
    }));
    fx.appendReviewRow({
      skill: "adversarial-review", via: "ship", pass: 3, commit_full: c3.head, tree: c3.tree,
      status: "clean", completed: true, findings: 4, critical: 0, source: "in-host", phase: "adversarial",
      review_binding: { state: "verified", start_wtree: c3.tree, end_wtree: c3.tree }, timestamp: new Date(nowMs - 20_000).toISOString(),
    });
    fs.mkdirSync(path.dirname(fx.ledgerPath()), { recursive: true });
    fs.writeFileSync(fx.ledgerPath(), JSON.stringify({
      v: 1, branch: fx.branch, slug: fx.slug, updated_at: t3,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: new Date(nowMs - 200_000).toISOString(), completed_at: t1, status: "issues_found", blocking_open: ["r1-rc-1"], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: new Date(nowMs - 140_000).toISOString(), completed_at: t2, status: "issues_found", blocking_open: ["legacy-preupgrade-finding-1"], evidence_paths: [] },
        { id: "r3", round_kind: "full", source: "dispatch", head: c3.head, tree: c3.tree, wtree: c3.tree, started_at: new Date(nowMs - 50_000).toISOString(), completed_at: t3, status: "issues_found", blocking_open: ["r3-med-1"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");

    const sum = fx.readSummary();
    const led = fx.readLedger();
    const der = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, { summary: sum, ledger: led, persistedState: null, priorStopLocked: false, nowMs });
    expect(der.ok, !der.ok ? der.reason : "").toBe(true);
    expect(der.input!.rounds.map((r) => r.evaluated_head_sha)).toEqual([c1.head, c2.head, c3.head]);
    const gate = evaluateLiveConvergenceGate(fx.repoDir, fx.env, { summary: sum, ledger: led, nowMs });
    expect(gate.allowed, gate.reason).toBe(true);
    expect(gate.convergenceRound).toBe(4);
    expect(gate.decision?.dedup_summary.deduped_open_substantive_count).toBe(1);
  }, 30_000);

  test("T22 (Capy Round 2 + S4 + R5 — strict isCleanScalar exclusions, under-reported blocking_count, and latest/consecutive legacy scalar rejection)", () => {
    const fx = makeParityRepo("feat/t22-scalar-strict-r5");
    const c1 = fx.commitFile("s.ts", "export const s = 1;\n", "r1");
    const c2 = fx.commitFile("s.ts", "export const s = 2;\n", "r2");
    const nowMs = Date.now();

    for (const badScalar of [
      { skill: "adversarial-review", via: "ship", status: "clean", findings: 4, issues_found: 1 },
      { skill: "adversarial-review", via: "ship", status: "clean", findings: 4, issues_open: 1 },
      { skill: "adversarial-review", via: "ship", status: "clean", findings: 4, findings_total: 4 },
      { skill: "review", via: "ship", status: "issues_found", converged: true, findings: 4 },
      { skill: "review", via: "ship", status: "stopped", gate: "passed", findings: 2 },
      { skill: "review", via: "ship", status: "issues_found", findings: 1 },
      { skill: "review", via: null, status: "issues_found", findings: 5, findings_fixed: 4, blocking_count: 4 },
      { skill: "review", via: null, status: "issues_found", findings: 5, findings_fixed: 4, findings_open: 3 },
      { skill: "review", via: null, status: "issues_found", findings: 5, findings_fixed: 4, unresolved: 2 },
    ]) {
      const r = resolveAuthoritativeRowFindings(badScalar, fx.stateRoot, fx.repoDir);
      expect(r.ok, JSON.stringify(badScalar)).toBe(false);
    }

    const t1 = new Date(nowMs - 120_000).toISOString();
    const t2 = new Date(nowMs - 60_000).toISOString();
    fx.appendReviewRow(mkVerifiedRow({
      pass: 1, head: c1.head, tree: c1.tree, ts: t1,
      findings: [{ root_cause_id: "rc-1", severity: "high", blocking: true, action: "open", path: "s.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/s1.ts", revision_sha: c1.head } }],
    }));
    fx.appendReviewRow({ skill: "review", via: null, commit: c2.head, status: "issues_found", completed: true, findings: 1, timestamp: t2 });
    fs.mkdirSync(path.dirname(fx.ledgerPath()), { recursive: true });
    fs.writeFileSync(fx.ledgerPath(), JSON.stringify({
      v: 1, branch: fx.branch, slug: fx.slug, updated_at: t2,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: new Date(nowMs - 140_000).toISOString(), completed_at: t1, status: "issues_found", blocking_open: ["rc-1"], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: new Date(nowMs - 80_000).toISOString(), completed_at: t2, status: "issues_found", blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const sumLatest = fx.readSummary();
    expect(sumLatest.records.at(-1)?.unlocated_blocking).toBe(true);
    expect(branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { branch: fx.branch, head: c2.head, tree: c2.tree, base: "main" }).blocked).toBe(true);
    const derLatest = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, { summary: sumLatest, ledger: fx.readLedger(), persistedState: null, priorStopLocked: false, nowMs });
    expect(derLatest.ok).toBe(false);
    if (!derLatest.ok) expect(derLatest.reason).toBe("legacy_scalar_latest_round_unverified");

    const fxConsec = makeParityRepo("feat/t22-consec-scalar");
    const k1 = fxConsec.commitFile("c.ts", "export const c = 1;\n", "r1");
    const k2 = fxConsec.commitFile("c.ts", "export const c = 2;\n", "r2");
    const k3 = fxConsec.commitFile("c.ts", "export const c = 3;\n", "r3");
    const tc1 = new Date(nowMs - 180_000).toISOString();
    const tc2 = new Date(nowMs - 120_000).toISOString();
    const tc3 = new Date(nowMs - 30_000).toISOString();
    fxConsec.appendReviewRow({ skill: "review", via: null, commit: k1.head, status: "issues_found", completed: true, findings: 3, timestamp: tc1 });
    fxConsec.appendReviewRow({ skill: "review", via: null, commit: k2.head, status: "issues_found", completed: true, findings: 2, timestamp: tc2 });
    fxConsec.appendReviewRow(mkVerifiedRow({
      pass: 3, head: k3.head, tree: k3.tree, ts: tc3,
      findings: [{ root_cause_id: "rc-k3", severity: "medium", blocking: true, action: "open", path: "c.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/c3.ts", revision_sha: k3.head } }],
    }));
    fs.mkdirSync(path.dirname(fxConsec.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxConsec.ledgerPath(), JSON.stringify({
      v: 1, branch: fxConsec.branch, slug: fxConsec.slug, updated_at: tc3,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: k1.head, tree: k1.tree, wtree: k1.tree, started_at: new Date(nowMs - 200_000).toISOString(), completed_at: tc1, status: "issues_found", blocking_open: [], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: k2.head, tree: k2.tree, wtree: k2.tree, started_at: new Date(nowMs - 140_000).toISOString(), completed_at: tc2, status: "issues_found", blocking_open: [], evidence_paths: [] },
        { id: "r3", round_kind: "full", source: "dispatch", head: k3.head, tree: k3.tree, wtree: k3.tree, started_at: new Date(nowMs - 50_000).toISOString(), completed_at: tc3, status: "issues_found", blocking_open: ["rc-k3"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const derConsec = deriveAuthoritativeConvergenceInput(fxConsec.repoDir, fxConsec.env, { summary: fxConsec.readSummary(), ledger: fxConsec.readLedger(), persistedState: null, priorStopLocked: false, nowMs });
    expect(derConsec.ok).toBe(false);
    if (!derConsec.ok) expect(derConsec.reason).toBe("consecutive_legacy_scalar_rounds_unverified");
  }, 30_000);

  test("T23 (S1 + S2 + S3 + R1 + R4 + R6 — cmdStop reason validation/redaction, explicit_human_stop prose immunity, permBodyStop bypass prevention & hard-vs-bare PR_ROUND_CAP parity)", () => {
    const fx = makeParityRepo("feat/t23-stop-security-and-parity");
    const h1 = fx.head(), t1 = fx.tree();
    const ts1 = new Date(Date.now() - 60_000).toISOString();
    fx.appendReviewRow(mkVerifiedRow({ pass: 1, head: h1, tree: t1, ts: ts1, findings: [], status: "clean" }));
    const bodyPath = path.join(fx.root, "pr.md");
    fs.writeFileSync(bodyPath, "## Summary\n\nT23 PR.\n");

    for (const badArgs of [
      ["stop", "--body", bodyPath, "--run", "s2-nl", "--since", new Date(Date.now() - 120_000).toISOString(), "--reason", "Human stop:\nrejected"],
      ["stop", "--body", bodyPath, "--run", "s2-empty", "--since", new Date(Date.now() - 120_000).toISOString(), "--reason", "   "],
      ["stop", "--body", bodyPath, "--run", "s2-missing", "--reason", "--since", new Date(Date.now() - 120_000).toISOString()],
    ]) {
      const r = spawnSync("bun", [...bunIsolationArgs(), RECEIPT_BIN, ...badArgs], { cwd: fx.repoDir, env: fx.env, encoding: "utf8", timeout: 30_000 });
      expect(r.status, JSON.stringify(badArgs)).toBe(2);
    }
    expect(receiptRuns(fs.readFileSync(bodyPath, "utf8")).length).toBe(0);

    const fakeHome = "/Users/" + "alice/private/proj";
    const s1Leak = spawnSync(
      "bun",
      [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", bodyPath, "--run", "s1-leak", "--since", new Date(Date.now() - 120_000).toISOString(), "--reason", `Human stop: path ${fakeHome} rejected`],
      { cwd: fx.repoDir, env: { ...fx.env, GSTACK_REPO_VISIBILITY: "public" }, encoding: "utf8", timeout: 30_000 },
    );
    expect(s1Leak.status, String(s1Leak.stderr)).toBe(3);
    expect(fs.readFileSync(bodyPath, "utf8")).not.toContain(fakeHome);

    const fakeCapyId = "jam_" + "01TESTCAPYID00000000000000";
    const s1Redact = spawnSync(
      "bun",
      [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", bodyPath, "--run", "s1-redact", "--since", new Date(Date.now() - 120_000).toISOString(), "--reason", `Human stop: fixed2 fallback & risk_escalation_detected in ${fakeCapyId}`],
      { cwd: fx.repoDir, env: { ...fx.env, GSTACK_REPO_VISIBILITY: "public" }, encoding: "utf8", timeout: 30_000 },
    );
    expect(s1Redact.status, String(s1Redact.stdout) + String(s1Redact.stderr)).toBe(0);
    const postedBody = fs.readFileSync(bodyPath, "utf8");
    expect(postedBody).not.toContain(fakeCapyId);
    const postedStop = receiptRuns(postedBody).at(-1)!;
    expect(postedStop.explicit_human_stop).toBe(true);
    expect(isPermanentReceiptStop(postedStop)).toBe(true);
    const localStop = fx.readLedger().stops.at(-1)!;
    expect(localStop.explicit_human_stop).toBe(true);
    expect(localStop.reversible_opt_out).toBeUndefined();
    expect(isPermanentConvergenceStop(localStop)).toBe(true);
    expect(isHardPermanentStopLock(localStop)).toBe(true);

    const fresh = makeParityRepo("feat/t23-fresh-host");
    const fh1 = fresh.head(), ft1 = fresh.tree();
    const cleanPreStopBody = [
      "## Summary", "", "PR with pre-stop clean receipt and later permanent stop.", "",
      "```gstack-ship-receipt",
      JSON.stringify({ schema_version: 1, head: fh1, run: "pre-stop-clean", review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }, ruled_notes: [{ finding: "x.ts:1:other", by: "Maintainer", reason: "unrelated" }] }),
      "```", "",
      "```gstack-receipt-runs",
      JSON.stringify({ head: fh1, tree: ft1, run: "d1-perm-stop", at: new Date().toISOString(), mark: "stop", reason: "Human stop: architecture rejected", explicit_human_stop: true, review_loop: { passes: 1, blocking_found: 2, deferred: 0, rounds: 1 } }),
      "```",
    ].join("\n");
    const capBlocked = branchRounds.unresolvedCapStopAt(fresh.repoDir, fresh.env, { branch: fresh.branch, head: fh1, tree: ft1, body: cleanPreStopBody, base: "main" });
    expect(capBlocked.blocked).toBe(true);
    if (capBlocked.blocked) expect(capBlocked.reason).toContain("stop_retroactive_unlock_forbidden");

    const fxBare = makeParityRepo("feat/t23-bare-cap-parity");
    const b1 = fxBare.commitFile("b.ts", "export const b = 1;\n", "b1");
    const b2 = fxBare.commitFile("b.ts", "export const b = 2;\n", "b2");
    const bareBody = [
      "## Summary", "", "Bare 2-round stop.", "",
      "```gstack-receipt-runs",
      JSON.stringify({ head: b1.head, tree: b1.tree, run: "bare-cap-stop", at: new Date().toISOString(), mark: "stop", review_loop: { passes: 2, blocking_found: 1, deferred: 0, rounds: 2 } }),
      "```",
    ].join("\n");
    // A stop with no reason never refuses a review: blocking_found also counts findings already fixed. Shipping waits for a clean full review.
    expect(isPermanentReceiptStop({ mark: "stop", review_loop: { passes: 2, blocking_found: 1 } })).toBe(false);
    expect(isHardPermanentStopLock({ source: "stop", mark: "stop", review_loop: { passes: 2, blocking_found: 1 } })).toBe(false);
    const gBareAuto = branchRounds.evaluateDispatchGate(fxBare.repoDir, fxBare.env, { base: "main", kind: "pass", nextStep: "full", prBody: bareBody });
    expect(gBareAuto?.allowed, gBareAuto?.reason).toBe(true);
    const bAuth = spawnSync("bun", [...bunIsolationArgs(), APPROVALS_BIN, "add", "--ask", "read-only verify", "--words", "approve read-only b2", "--by", "Maintainer", "--scope", `read_only_review ${b2.head}`, "--outcome", "approved"], { cwd: fxBare.repoDir, env: fxBare.env, encoding: "utf8", timeout: 30_000 });
    expect(bAuth.status, String(bAuth.stderr)).toBe(0);
    const gBareRo = branchRounds.evaluateDispatchGate(fxBare.repoDir, fxBare.env, { base: "main", kind: "pass", nextStep: "full", readOnly: true, prBody: bareBody });
    expect(gBareRo?.allowed, gBareRo?.reason).toBe(true);
    expect(gBareRo?.mode).toBe("read-only-verify");
    expect(branchRounds.unresolvedCapStopAt(fxBare.repoDir, fxBare.env, { branch: fxBare.branch, head: b2.head, tree: b2.tree, body: bareBody, base: "main" }).blocked).toBe(true);
    fxBare.appendReviewRow(mkVerifiedRow({ pass: 1, head: b2.head, tree: b2.tree, ts: new Date().toISOString(), status: "clean", findings: [] }));
    expect(branchRounds.unresolvedCapStopAt(fxBare.repoDir, fxBare.env, { branch: fxBare.branch, head: b2.head, tree: b2.tree, body: bareBody, base: "main" }).blocked).toBe(false);
  }, 60_000);

  test("T24 (S5 + S6 + S7 + S8 + R2 + R3 + R7 + R8 + R10 — voice spoofing/dup-merge, undispatched/short-SHA/order scan, elapsed env, cmdStop HEAD lineage & attempt-scoped superseding)", () => {
    const nowMs = Date.now();
    for (const attemptReason of [
      "PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence fail-closed: invalid_elapsed_hours_env)",
      "PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence fail-closed: unavailable_authoritative_voice_row)",
      "PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence stopped (converged_zero_blockers))",
    ]) {
      expect(isAttemptScopedStopReason(attemptReason), attemptReason).toBe(true);
      expect(isPermanentStopLock({ source: "cap-refusal", reason: attemptReason, rounds: 2 }), attemptReason).toBe(false);
    }
    expect(isMachineLocalRefusalReason("convergence fail-closed: persisted_state_corrupt_json")).toBe(true);
    expect(isPermanentStopLock({ source: "cap-refusal", reason: "convergence fail-closed: persisted_state_corrupt_json", rounds: 2 })).toBe(false);
    expect(isPermanentStopLock({ source: "cap-refusal", reason: "convergence fail-closed: persisted_state_unreadable", rounds: 2 })).toBe(true);
    expect(isAttemptScopedStopReason("convergence fail-closed: persisted_state_unreadable")).toBe(false);
    // The retired rollback flag only restored the 2-round cap, so an old stop naming it alone locks nothing
    expect(isPermanentStopLock({ source: "cap-refusal", reason: "convergence fail-closed: persisted_rollback_active", rounds: 2 })).toBe(false);

    const fxV = makeParityRepo("feat/t24-voice-spoof-dup");
    const vc1 = fxV.commitFile("v.ts", "export const v = 1;\n", "r1");
    const vc2 = fxV.commitFile("v.ts", "export const v = 2;\n", "r2");
    const tv1 = new Date(nowMs - 120_000).toISOString();
    const tv1b = new Date(nowMs - 110_000).toISOString();
    const tv2 = new Date(nowMs - 30_000).toISOString();
    fxV.appendReviewRow(mkVerifiedRow({
      pass: 1, head: vc1.head, tree: vc1.tree, ts: tv1,
      findings: [{ root_cause_id: "rc-v1", severity: "high", blocking: true, action: "open", path: "v.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/v1.ts", revision_sha: vc1.head } }],
    }));
    fxV.appendReviewRow({
      ...mkVerifiedRow({ pass: 1, head: vc1.head, tree: vc1.tree, ts: tv1b, findings: [], status: "clean" }),
      review_roles_completed: ["step9", "outside-voice"],
    });
    fxV.appendReviewRow(mkVerifiedRow({
      pass: 2, head: vc2.head, tree: vc2.tree, ts: tv2, status: "clean",
      findings: [{ root_cause_id: "rc-v1", severity: "high", blocking: true, action: "closed", status: "verified_closed", path: "v.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/v1.ts", revision_sha: vc2.head } }],
    }));
    fxV.appendReviewRow({
      skill: "codex-review", via: "ship", pass: 2, commit_full: vc2.head, tree: vc2.tree,
      status: "issues_found", completed: true, source: "codex", phase: "adversarial", outside_provider: "codex", outside_status: "completed",
      review_binding: { state: "verified", start_wtree: vc2.tree, end_wtree: vc2.tree }, timestamp: new Date(nowMs - 20_000).toISOString(),
      findings: [
        { root_cause_id: "rc-spoof-1", severity: "high", blocking: true, action: "open", path: "v.ts", line: 2, _voice_class: "targeted", specialist: "adversarial", evidence: { reproducer_type: "test_case", reference: "test/vs1.ts", revision_sha: vc2.head } },
        { root_cause_id: "rc-spoof-2", severity: "high", blocking: true, action: "open", path: "v.ts", line: 3, _voice_class: "targeted", specialist: "adversarial", evidence: { reproducer_type: "test_case", reference: "test/vs2.ts", revision_sha: vc2.head } },
      ],
    });
    fs.mkdirSync(path.dirname(fxV.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxV.ledgerPath(), JSON.stringify({
      v: 1, branch: fxV.branch, slug: fxV.slug, updated_at: tv2,
      rounds: [
        { id: "r1", pass_id: "p1", round_kind: "full", source: "dispatch", head: vc1.head, tree: vc1.tree, wtree: vc1.tree, started_at: new Date(nowMs - 140_000).toISOString(), completed_at: tv1, status: "issues_found", blocking_open: ["rc-v1"], evidence_paths: [] },
        { id: "r2", pass_id: "p2", round_kind: "full", source: "dispatch", head: vc2.head, tree: vc2.tree, wtree: vc2.tree, started_at: new Date(nowMs - 50_000).toISOString(), completed_at: tv2, status: "issues_found", blocking_open: ["rc-spoof-1", "rc-spoof-2"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const gateV = evaluateLiveConvergenceGate(fxV.repoDir, fxV.env, { summary: fxV.readSummary(), ledger: fxV.readLedger(), nowMs });
    expect(gateV.allowed, gateV.reason).toBe(true);
    expect(gateV.decision?.decision).toBe("allow_converging_continue");
    expect(gateV.decision?.can_ship).toBe(false);
    expect(gateV.decision?.gate_results.closures_gt_new_substantive).toBe(false);

    const fxLeg = makeParityRepo("feat/t24-short-sha-order");
    const h0 = fxLeg.head();
    const l1 = fxLeg.commitFile("l.ts", "export const l = 1;\n", "l1");
    const l2 = fxLeg.commitFile("l.ts", "export const l = 2;\n", "l2");
    const tl0 = new Date(nowMs - 240_000).toISOString();
    const tl1 = new Date(nowMs - 180_000).toISOString();
    const tl2 = new Date(nowMs - 60_000).toISOString();
    fxLeg.appendReviewRow({ skill: "review", commit: h0.slice(0, 7), status: "clean", completed: true, findings: 0, timestamp: tl0 });
    fxLeg.appendReviewRow({ skill: "review", via: null, commit: l1.head.slice(0, 7), status: "issues_found", completed: true, findings: 3, timestamp: tl1 });
    fxLeg.appendReviewRow({
      skill: "review", via: "ship", commit_full: l2.head, tree: l2.tree, status: "issues_found", completed: true,
      review_binding: { state: "verified", start_wtree: l2.tree, end_wtree: l2.tree }, timestamp: tl2,
      findings: [{ root_cause_id: "rc-l2", severity: "medium", blocking: true, action: "open", path: "l.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/l2.ts", revision_sha: l2.head } }],
    });
    fxLeg.appendReviewRow({
      skill: "adversarial-review", via: "ship", pass: 2, commit_full: l2.head, tree: l2.tree,
      status: "clean", completed: true, findings: 2, critical: 0, source: "in-host", phase: "adversarial",
      review_binding: { state: "verified", start_wtree: l2.tree, end_wtree: l2.tree }, timestamp: new Date(nowMs - 50_000).toISOString(),
    });
    const preRows = branchStarts.readShipReviewRows(fxLeg.reviewLogPath(), { stateRoot: fxLeg.stateRoot, cwd: fxLeg.repoDir, base: "main" });
    expect(preRows.map((r) => r.commit_full ?? r.commit)).toEqual([l1.head.slice(0, 7), l2.head]);
    fs.mkdirSync(path.dirname(fxLeg.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxLeg.ledgerPath(), JSON.stringify({
      v: 1, branch: fxLeg.branch, slug: fxLeg.slug, updated_at: tl2,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: l1.head, tree: l1.tree, wtree: l1.tree, started_at: new Date(nowMs - 200_000).toISOString(), completed_at: tl1, status: "issues_found", blocking_open: [], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: l2.head, tree: l2.tree, wtree: l2.tree, started_at: new Date(nowMs - 80_000).toISOString(), completed_at: tl2, status: "issues_found", blocking_open: ["rc-l2"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const derLeg = deriveAuthoritativeConvergenceInput(fxLeg.repoDir, fxLeg.env, { summary: fxLeg.readSummary(), ledger: fxLeg.readLedger(), persistedState: null, priorStopLocked: false, nowMs });
    expect(derLeg.ok, !derLeg.ok ? derLeg.reason : "").toBe(true);
    expect(derLeg.input!.rounds.map((r) => r.evaluated_head_sha)).toEqual([l1.head, l2.head]);

    const s = seedConvergingTwoRounds("feat/t24-r2-r3-head-lineage");
    const c3 = s.fx.commitFile("app.ts", "export const v = 99;\n", "r3 fix commit");
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: "PR_ROUND_CAP: convergence fail-closed: invalid_elapsed_hours_env" });
    const stopBodyPath = path.join(s.fx.root, "r2-stop.md");
    fs.writeFileSync(stopBodyPath, "## Summary\n\nAttempt-scoped stop on H3.\n");
    const stopR2 = spawnSync(
      "bun",
      [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", stopBodyPath, "--run", "r2-attempt-h3", "--since", new Date(nowMs - 300_000).toISOString()],
      { cwd: s.fx.repoDir, env: s.fx.env, encoding: "utf8", timeout: 30_000 },
    );
    expect(stopR2.status, String(stopR2.stderr)).toBe(0);
    const r2Marker = receiptRuns(fs.readFileSync(stopBodyPath, "utf8")).at(-1)!;
    expect(r2Marker.reason).toContain("invalid_elapsed_hours_env");
    expect(isPermanentReceiptStop(r2Marker)).toBe(false);

    const ledR3 = s.fx.readLedger();
    const attemptCap = ledR3.stops.find((st) => st.source === "cap-refusal")!;
    expect(attemptCap.unresolved_blockers.length).toBeGreaterThan(0);
    const tAfter = new Date(Date.parse(attemptCap.at) + 5_000).toISOString();
    expect(branchStarts.isSupersededCapRefusal(
      attemptCap,
      { head: c3.head, tree: c3.tree },
      { rounds: 3, cap: 2, records: [{ source: "dispatch", head: c3.head, tree: c3.tree, started_at: tAfter, completed_at: tAfter, status: "clean" }] },
    )).toBe(true);
  }, 60_000);

  test("T25 (Catch #14 — reasonless legacy 1.112.0.0 PR-body mark:stop reconciled with local reversible PR_ROUND_CAP ledger + permanent/unrelated negative controls)", () => {
    const s = seedConvergingTwoRounds("feat/t25-catch14-legacy-reasonless-stop");
    const legacyCapReason = "PR_ROUND_CAP: branch=feat/t25-catch14-legacy-reasonless-stop already spent 2/2 review rounds (2 full, 0 scoped); refusing a third automated review round";
    // Local branch ledger recorded a reversible 2-round PR_ROUND_CAP cap-refusal + bare PR_ROUND_CAP stop (exact 1.112.0.0 state)
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: legacyCapReason });
    branchRounds.recordBranchStop(s.fx.repoDir, s.fx.env, {
      run: "ship-legacy-112", head: s.h2, tree: s.t2, passes: 2, unresolvedBlockers: ["app.ts:1:b1"], reason: "PR_ROUND_CAP",
    });
    // PR body written by 1.112.0.0: mark:"stop" WITHOUT a reason field
    const legacyPrBody = [
      "## Summary", "", "Legacy 1.112.0.0 stopped PR.", "",
      "```gstack-receipt-runs",
      JSON.stringify({ head: s.h2, tree: s.t2, run: "ship-legacy-112", at: new Date().toISOString(), mark: "stop", review_loop: { passes: 2, blocking_found: 1, deferred: 0, rounds: 2 } }),
      "```",
    ].join("\n");
    const led = s.fx.readLedger();
    const bodyRun = receiptRuns(legacyPrBody)[0]!;

    // Unit assertions across reconciliation + local/hosted/bridge/shadow parity
    expect(isLegacyReasonlessCapStopReconciled(bodyRun, led.stops, led.rounds)).toBe(true);
    expect(isReceiptStopPermanentWithLedger(bodyRun, led.stops, led.rounds)).toBe(false);
    expect(led.stops.some((st) => isStopPermanentWithLedger(st, led.stops, led.rounds))).toBe(false);
    expect(hasAuthoritativePriorStopLock(led, led.stops, legacyPrBody)).toBe(false);
    expect(hasPriorLockedStop(led, led.stops, legacyPrBody)).toBe(false);

    // Live dispatch gate does NOT latch external_prior_stop_locked and admits Round 3 convergence-continue!
    const sum = s.fx.readSummary(legacyPrBody);
    expect(sum.external_prior_stop_locked).toBeUndefined();
    const gate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, {
      base: "main", kind: "pass", nextStep: "full", pass: 2, last: "full", prBody: legacyPrBody,
    });
    expect(gate?.allowed, gate?.reason).toBe(true);
    expect(gate?.mode).toBe("convergence-continue");
    expect(gate?.convergenceRound).toBe(3);

    // Negative control 1: explicit permanent D1 human stop on PR body stays 100% locked fail-closed EVEN WITH local reversible PR_ROUND_CAP
    const explicitHumanBody = mkPrStopBody({ head: s.h2, tree: s.t2, run: "ship-d1-human", reason: "Human stop: security issue — implementation rejected" });
    expect(isReceiptStopPermanentWithLedger(receiptRuns(explicitHumanBody)[0]!, led.stops, led.rounds)).toBe(true);
    expect(hasAuthoritativePriorStopLock(led, led.stops, explicitHumanBody)).toBe(true);
    expect(hasPriorLockedStop(led, led.stops, explicitHumanBody)).toBe(true);
    const gateHuman = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, {
      base: "main", kind: "pass", nextStep: "full", pass: 2, last: "full", prBody: explicitHumanBody,
    });
    expect(gateHuman?.allowed).toBe(false);
    expect(gateHuman?.reason).toContain("stop_retroactive_unlock_forbidden");

    // Reasonless PR-body mark:stop WITHOUT a matching local cap refusal (or from an unrelated closed PR) admits the next review too
    expect(isReceiptStopPermanentWithLedger(bodyRun, [], [])).toBe(false);
    const unrelatedBody = [
      "## Summary", "", "Unrelated closed PR.", "",
      "```gstack-receipt-runs",
      JSON.stringify({ head: "a".repeat(40), tree: "b".repeat(40), run: "closed-other", at: new Date().toISOString(), mark: "stop", review_loop: { passes: 2, blocking_found: 1, deferred: 0, rounds: 2 } }),
      "```",
    ].join("\n");
    expect(isReceiptStopPermanentWithLedger(receiptRuns(unrelatedBody)[0]!, led.stops, led.rounds)).toBe(false);
    expect(hasAuthoritativePriorStopLock(led, led.stops, unrelatedBody)).toBe(false);

    // Negative control 2: a genuine permanent convergence stop in the local ledger still locks beside a reasonless PR-body stop
    const ledWithPerm = {
      ...led,
      stops: [...led.stops, { at: new Date().toISOString(), head: s.h2, tree: s.t2, rounds: 2, cap: 2, reason: "PR_ROUND_CAP: convergence stopped (stop_critical_defect)", unresolved_blockers: ["c1"], evidence_paths: [], source: "cap-refusal" as const }],
    };
    expect(isLegacyReasonlessCapStopReconciled(bodyRun, ledWithPerm.stops, ledWithPerm.rounds)).toBe(false);
    expect(hasAuthoritativePriorStopLock(ledWithPerm, ledWithPerm.stops, legacyPrBody)).toBe(true);
  }, 30_000);

  test("T26 (Pass 2 + Capy Round 3 regressions — strict Catch #14 reconciliation, read_only external lock guard, Step-9 voice pinning, readOnly overlap timing, legacy absent-via without dispatch, clearLegacyStopLock, cmdCarry permanent stop refusal & Pass-2 stage unconsumed start)", () => {
    const nowMs = Date.now();
    // P2-S1: operational transient refusals (working_tree_dirty, PR_HISTORY_UNAVAILABLE) or an earlier commit's cap never reconcile an unrelated reasonless mark:stop
    const hA = "1".repeat(40), hB = "2".repeat(40), hC = "3".repeat(40);
    const tA = "a".repeat(40), tB = "b".repeat(40), tC = "c".repeat(40);
    const dirtyCapH1 = { source: "cap-refusal" as const, head: hA, tree: tA, rounds: 2, cap: 2, reason: "PR_ROUND_CAP: working_tree_dirty", transient_refusal: true as const };
    const revCapH2 = { source: "cap-refusal" as const, head: hB, tree: tB, rounds: 2, cap: 2, reason: "PR_ROUND_CAP: branch=feat/x already spent 2/2 review rounds (2 full, 0 scoped); refusing a third automated review round" };
    const stopH2 = { mark: "stop" as const, head: hB, tree: tB, run: "r2", review_loop: { passes: 2, blocking_found: 1, rounds: 2 } };
    const stopH3 = { mark: "stop" as const, head: hC, tree: tC, run: "r3", review_loop: { passes: 2, blocking_found: 1, rounds: 2 } };
    expect(isLegacyReasonlessCapStopReconciled(stopH2, [dirtyCapH1], [{ head: hA, tree: tA }, { head: hB, tree: tB }])).toBe(false);
    expect(isLegacyReasonlessCapStopReconciled(stopH3, [revCapH2], [{ head: hB, tree: tB }, { head: hC, tree: tC }])).toBe(false);
    expect(isLegacyReasonlessCapStopReconciled(stopH2, [revCapH2], [])).toBe(true);

    // P2-S2 + Capy Round 3 #2: authorized read_only_review stays blocked when ledger.external_prior_stop_locked or hosted.hasStopLock is true alongside a clean current prBody
    const fxRoExt = makeParityRepo("feat/t26-ro-ext-lock");
    const ro1 = fxRoExt.commitFile("ro.ts", "export const r = 1;\n", "ro1");
    const roAuth = spawnSync("bun", [...bunIsolationArgs(), APPROVALS_BIN, "add", "--ask", "read-only verify", "--words", "approve read-only ro1", "--by", "Maintainer", "--scope", `read_only_review ${ro1.head}`, "--outcome", "approved"], { cwd: fxRoExt.repoDir, env: fxRoExt.env, encoding: "utf8", timeout: 30_000 });
    expect(roAuth.status, String(roAuth.stderr)).toBe(0);
    const cleanPrBody = "## Summary\n\nClean current PR body with no stop marker.\n";
    const gHostedLock = branchRounds.evaluateDispatchGate(fxRoExt.repoDir, fxRoExt.env, {
      base: "main", kind: "pass", nextStep: "full", readOnly: true, prBody: cleanPrBody,
      hosted: { prNumber: 2, hasStopLock: true, queried: true },
    });
    expect(gHostedLock?.allowed).toBe(false);
    expect(gHostedLock?.reason).toContain("stop_retroactive_unlock_forbidden");
    // Persisted ledger.external_prior_stop_locked with clean current prBody stays blocked both at <cap and at >=cap (where hardOnly=true activates!)
    fs.mkdirSync(path.dirname(fxRoExt.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxRoExt.ledgerPath(), JSON.stringify({
      v: 1, branch: fxRoExt.branch, slug: fxRoExt.slug, updated_at: new Date().toISOString(),
      rounds: [], stops: [], external_prior_stop_locked: true,
    }, null, 2) + "\n");
    const gLedgerLock = branchRounds.evaluateDispatchGate(fxRoExt.repoDir, fxRoExt.env, {
      base: "main", kind: "pass", nextStep: "full", readOnly: true, prBody: cleanPrBody,
    });
    expect(gLedgerLock?.allowed).toBe(false);
    expect(gLedgerLock?.reason).toContain("stop_retroactive_unlock_forbidden");

    // Capped-history (rounds=2 >= cap) explicitly exercises hardOnly=true in isExternalStopLocked against clean replacement PR bodies
    const ro2 = fxRoExt.commitFile("ro.ts", "export const r = 2;\n", "ro2");
    const ro2Auth = spawnSync("bun", [...bunIsolationArgs(), APPROVALS_BIN, "add", "--ask", "read-only verify capped", "--words", "approve read-only ro2", "--by", "Maintainer", "--scope", `read_only_review ${ro2.head}`, "--outcome", "approved"], { cwd: fxRoExt.repoDir, env: fxRoExt.env, encoding: "utf8", timeout: 30_000 });
    expect(ro2Auth.status, String(ro2Auth.stderr)).toBe(0);
    const cappedRounds = [
      { id: "c1", round_kind: "full", source: "dispatch", head: ro1.head, tree: ro1.tree, wtree: ro1.tree, started_at: new Date(nowMs - 120_000).toISOString(), completed_at: new Date(nowMs - 90_000).toISOString(), status: "clean", blocking_open: [], evidence_paths: [] },
      { id: "c2", round_kind: "full", source: "dispatch", head: ro1.head, tree: ro1.tree, wtree: ro1.tree, started_at: new Date(nowMs - 80_000).toISOString(), completed_at: new Date(nowMs - 60_000).toISOString(), status: "clean", blocking_open: [], evidence_paths: [] },
    ];
    // (i) Capped history + hosted hard stop + clean replacement PR body -> BLOCKED
    fs.writeFileSync(fxRoExt.ledgerPath(), JSON.stringify({ v: 1, branch: fxRoExt.branch, slug: fxRoExt.slug, updated_at: new Date().toISOString(), rounds: cappedRounds, stops: [] }, null, 2) + "\n");
    const gCapHostedHard = branchRounds.evaluateDispatchGate(fxRoExt.repoDir, fxRoExt.env, {
      base: "main", kind: "pass", nextStep: "full", readOnly: true, prBody: cleanPrBody,
      hosted: { prNumber: 2, hasStopLock: true, hasHardStopLock: true, queried: true },
    });
    expect(gCapHostedHard?.allowed).toBe(false);
    expect(gCapHostedHard?.reason).toContain("stop_retroactive_unlock_forbidden");
    // (ii) Capped history + persisted hard stop (and pre-upgrade undefined hard flag) + clean PR body -> BLOCKED
    for (const hardFlag of [true, undefined] as const) {
      fs.writeFileSync(fxRoExt.ledgerPath(), JSON.stringify({
        v: 1, branch: fxRoExt.branch, slug: fxRoExt.slug, updated_at: new Date().toISOString(),
        rounds: cappedRounds, stops: [], external_prior_stop_locked: true,
        ...(hardFlag !== undefined ? { external_prior_hard_stop_locked: hardFlag } : {}),
      }, null, 2) + "\n");
      const gCapLedgerHard = branchRounds.evaluateDispatchGate(fxRoExt.repoDir, fxRoExt.env, {
        base: "main", kind: "pass", nextStep: "full", readOnly: true, prBody: cleanPrBody,
      });
      expect(gCapLedgerHard?.allowed, `hardFlag=${String(hardFlag)}`).toBe(false);
      expect(gCapLedgerHard?.reason).toContain("stop_retroactive_unlock_forbidden");
    }
    // (iii) Control: capped history + persisted bare soft stop (external_prior_hard_stop_locked: false) + clean PR body -> ALLOWED read-only-verify
    fs.writeFileSync(fxRoExt.ledgerPath(), JSON.stringify({
      v: 1, branch: fxRoExt.branch, slug: fxRoExt.slug, updated_at: new Date().toISOString(),
      rounds: cappedRounds, stops: [], external_prior_stop_locked: true, external_prior_hard_stop_locked: false,
    }, null, 2) + "\n");
    const gCapSoftOk = branchRounds.evaluateDispatchGate(fxRoExt.repoDir, fxRoExt.env, {
      base: "main", kind: "pass", nextStep: "full", readOnly: true, prBody: cleanPrBody,
    });
    expect(gCapSoftOk?.allowed, gCapSoftOk?.reason).toBe(true);
    expect(gCapSoftOk?.mode).toBe("read-only-verify");

    // Capy Round 3 #1: pre-ledger absent-via scalar blocker row AND via:null row with later dispatched commit stay visible in readShipReviewRows
    const fxAbs = makeParityRepo("feat/t26-absent-via-legacy");
    const a1 = fxAbs.commitFile("a.ts", "export const a = 1;\n", "a1");
    const a2 = fxAbs.commitFile("a.ts", "export const a = 2;\n", "a2");
    fxAbs.appendReviewRow({ skill: "review", commit: a1.head, status: "issues_found", completed: true, findings: 4, timestamp: new Date(nowMs - 120_000).toISOString() });
    const rowsNoDisp = branchStarts.readShipReviewRows(fxAbs.reviewLogPath(), { stateRoot: fxAbs.stateRoot, cwd: fxAbs.repoDir, base: "main" });
    expect(rowsNoDisp.length).toBe(1);
    expect(rowsNoDisp[0]!.commit).toBe(a1.head);
    const fxNullLater = makeParityRepo("feat/t26-null-via-with-dispatched");
    const n1 = fxNullLater.commitFile("n.ts", "export const n = 1;\n", "n1");
    const n2 = fxNullLater.commitFile("n.ts", "export const n = 2;\n", "n2");
    fxNullLater.appendReviewRow({ skill: "review", via: null, commit: n1.head, status: "issues_found", completed: true, findings: 3, timestamp: new Date(nowMs - 120_000).toISOString() });
    fxNullLater.appendReviewRow(mkVerifiedRow({ pass: 2, head: n2.head, tree: n2.tree, ts: new Date(nowMs - 60_000).toISOString(), findings: [], status: "clean" }));
    const rowsWithDisp = branchStarts.readShipReviewRows(fxNullLater.reviewLogPath(), {
      dispatchedCommits: new Set([n2.head]), dispatchedTrees: new Set([n2.tree]),
      stateRoot: fxNullLater.stateRoot, cwd: fxNullLater.repoDir, base: "main",
    });
    expect(rowsWithDisp.map((r) => r.commit_full ?? r.commit)).toEqual([n1.head, n2.head]);

    // P2-S3: Step-9 skill:"review" row cannot spoof voice_class/raised_by/specialist ("outside-voice"/"adversarial-native"/"fix-check") to bypass trend gates (T27/T28 also pin raised_by:"targeted" vs corroborated Step-11 promotion)
    const fxSp = makeParityRepo("feat/t26-step9-voice-pin");
    const sp1 = fxSp.commitFile("sp.ts", "export const sp = 1;\n", "sp1");
    const sp2 = fxSp.commitFile("sp.ts", "export const sp = 2;\n", "sp2");
    const tsp1 = new Date(nowMs - 120_000).toISOString();
    const tsp2 = new Date(nowMs - 30_000).toISOString();
    fxSp.appendReviewRow(mkVerifiedRow({
      pass: 1, head: sp1.head, tree: sp1.tree, ts: tsp1,
      findings: [{ root_cause_id: "rc-sp1", severity: "high", blocking: true, action: "open", path: "sp.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/sp1.ts", revision_sha: sp1.head } }],
    }));
    fxSp.appendReviewRow(mkVerifiedRow({
      pass: 2, head: sp2.head, tree: sp2.tree, ts: tsp2,
      findings: [
        { root_cause_id: "rc-sp1", severity: "high", blocking: true, action: "closed", status: "verified_closed", path: "sp.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/sp1.ts", revision_sha: sp2.head } },
        { root_cause_id: "rc-sp-fake-1", severity: "high", blocking: true, action: "open", path: "sp.ts", line: 2, raised_by: "outside-voice", voice_class: "outside-voice", voice: "codex", specialist: "adversarial", evidence: { reproducer_type: "test_case", reference: "test/sp2.ts", revision_sha: sp2.head } } as any,
        { root_cause_id: "rc-sp-fake-2", severity: "high", blocking: true, action: "open", path: "sp.ts", line: 3, raised_by: "adversarial-native", voice_class: "adversarial-native", specialist: "fix-check", evidence: { reproducer_type: "test_case", reference: "test/sp3.ts", revision_sha: sp2.head } } as any,
      ],
    }));
    fs.mkdirSync(path.dirname(fxSp.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxSp.ledgerPath(), JSON.stringify({
      v: 1, branch: fxSp.branch, slug: fxSp.slug, updated_at: tsp2,
      rounds: [
        { id: "r1", pass_id: "p1", round_kind: "full", source: "dispatch", head: sp1.head, tree: sp1.tree, wtree: sp1.tree, started_at: new Date(nowMs - 140_000).toISOString(), completed_at: tsp1, status: "issues_found", blocking_open: ["rc-sp1"], evidence_paths: [] },
        { id: "r2", pass_id: "p2", round_kind: "full", source: "dispatch", head: sp2.head, tree: sp2.tree, wtree: sp2.tree, started_at: new Date(nowMs - 50_000).toISOString(), completed_at: tsp2, status: "issues_found", blocking_open: ["rc-sp-fake-1", "rc-sp-fake-2"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const gateSp = evaluateLiveConvergenceGate(fxSp.repoDir, fxSp.env, { summary: fxSp.readSummary(), ledger: fxSp.readLedger(), nowMs });
    expect(gateSp.allowed, gateSp.reason).toBe(true);
    expect(gateSp.decision?.decision).toBe("allow_converging_continue");
    expect(gateSp.decision?.can_ship).toBe(false);
    expect(gateSp.decision?.gate_results.closures_gt_new_substantive).toBe(false);

    // P2-S4: markTrailingReadOnlyOverlaps preserves Pass 2 when Pass 3 read_only starts 2s later and runs 58s
    const fxOv = makeParityRepo("feat/t26-readonly-overlap-timing");
    const ov1 = fxOv.commitFile("ov.ts", "export const o = 1;\n", "ov1");
    const ov2 = fxOv.commitFile("ov.ts", "export const o = 2;\n", "ov2");
    const tOv1 = new Date(nowMs - 180_000).toISOString();
    const tOv2Finish = new Date(nowMs - 70_000).toISOString();
    const tOv3Start = new Date(nowMs - 68_000).toISOString(); // 2s after Pass 2 finished!
    const tOv3Finish = new Date(nowMs - 10_000).toISOString(); // 58s runtime!
    fxOv.appendReviewRow(mkVerifiedRow({
      pass: 1, head: ov1.head, tree: ov1.tree, ts: tOv1,
      findings: [
        { root_cause_id: "rc-ov-1", severity: "high", blocking: true, action: "open", path: "ov.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/o1.ts", revision_sha: ov1.head } },
        { root_cause_id: "rc-ov-2", severity: "high", blocking: true, action: "open", path: "ov.ts", line: 2, evidence: { reproducer_type: "test_case", reference: "test/o2.ts", revision_sha: ov1.head } },
      ],
    }));
    fxOv.appendReviewRow(mkVerifiedRow({
      pass: 2, head: ov2.head, tree: ov2.tree, ts: tOv2Finish,
      findings: [
        { root_cause_id: "rc-ov-1", severity: "high", blocking: true, action: "closed", status: "verified_closed", path: "ov.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/o1.ts", revision_sha: ov2.head } },
        { root_cause_id: "rc-ov-2", severity: "high", blocking: true, action: "open", path: "ov.ts", line: 2, evidence: { reproducer_type: "test_case", reference: "test/o2.ts", revision_sha: ov2.head } },
      ],
    }));
    fxOv.appendReviewRow(mkVerifiedRow({ pass: 3, head: ov2.head, tree: ov2.tree, ts: tOv3Finish, findings: [], status: "clean" }));
    const scanOv = scanAuthoritativeReviewLog(fxOv.reviewLogPath(), fxOv.stateRoot, fxOv.repoDir, {
      readOnlyKeys: new Set([`${ov2.head}:${ov2.tree}`]),
      fixKeys: new Set([`${ov1.head}:${ov1.tree}`, `${ov2.head}:${ov2.tree}`]),
      roWindowByKey: new Map([[`${ov2.head}:${ov2.tree}`, { startMs: Date.parse(tOv3Start), completedMs: Date.parse(tOv3Finish) }]]),
      env: fxOv.env,
    });
    expect(scanOv.ok, scanOv.reason).toBe(true);
    const sameHtRows = scanOv.rounds.filter((r) => r.head === ov2.head && r.tree === ov2.tree);
    expect(sameHtRows.length).toBe(2);
    expect(sameHtRows[0]!.readOnly).toBe(false);
    expect(sameHtRows[1]!.readOnly).toBe(true);

    // P2-I1: cmdCarry refuses to carry a pre-stop clean receipt past a permanent PR stop lock
    const fxCarry = makeParityRepo("feat/t26-carry-perm-stop");
    const cy1 = fxCarry.commitFile("cy.ts", "export const cy = 1;\n", "cy1");
    const cy2 = fxCarry.commitFile("docs/note.md", "note\n", "cy2 docs");
    const carryBodyPath = path.join(fxCarry.root, "carry-pr.md");
    fs.writeFileSync(carryBodyPath, [
      "## Summary", "", "Pre-stop clean receipt then permanent stop.", "",
      "```gstack-ship-receipt",
      JSON.stringify({ schema_version: 1, head: cy1.head, tree: cy1.tree, base: "main", run: "carry-pre-stop", review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }, review_depth: { depth: "standard", runtime_lines: 1, reasons: [] } }),
      "```", "",
      "```gstack-receipt-runs",
      JSON.stringify({ head: cy1.head, tree: cy1.tree, run: "carry-perm-stop", at: new Date().toISOString(), mark: "stop", reason: "Human stop: architecture rejected", explicit_human_stop: true, review_loop: { passes: 1, blocking_found: 1, deferred: 0, rounds: 1 } }),
      "```",
    ].join("\n"));
    expect(branchRounds.unresolvedCapStopAt(fxCarry.repoDir, fxCarry.env, { branch: fxCarry.branch, head: cy2.head, tree: cy2.tree, body: fs.readFileSync(carryBodyPath, "utf8"), base: "main" }).blocked).toBe(true);

    // Fix 6: matchesOriginalInterruptedManifest allows an in-progress Pass 2 with its open review start token at any round count, and never one whose start token it does not hold
    const fxM = makeParityRepo("feat/t26-pass2-inprogress-stage");
    const mfDir = path.join(fxM.root, "p2");
    fs.mkdirSync(mfDir, { recursive: true });
    const mfPath = path.join(mfDir, "pass-manifest.json");
    const ledFile = path.join(mfDir, "review-ledger.jsonl");
    fs.writeFileSync(ledFile, JSON.stringify({ event: "rendered", role: "specialist-batched" }) + "\n");
    const startUuid = "11111111-2222-4333-8444-555555555555";
    const meta = { out: mfDir, ledger: ledFile, diff_base: fxM.head(), bound_head: fxM.head(), bound_tree: fxM.tree(), log_starts: { review: startUuid } };
    const unconsumed = [{ token: startUuid, file: fxM.reviewLogPath(), branch: fxM.branch, skill: "review", wtree: fxM.tree(), started_at: new Date().toISOString() }];
    expect(branchStarts.matchesOriginalInterruptedManifest(fxM.repoDir, mfPath, meta, 2, 2, unconsumed, { admittedInProgress: false })).toBe(true);
    expect(branchStarts.matchesOriginalInterruptedManifest(fxM.repoDir, mfPath, meta, 2, 2, [{ ...unconsumed[0]!, token: "99999999-2222-4333-8444-555555555555" }], { admittedInProgress: true })).toBe(false);
    expect(branchStarts.matchesOriginalInterruptedManifest(fxM.repoDir, mfPath, meta, 2, 2, unconsumed, { admittedInProgress: true })).toBe(true);
  }, 60_000);

  test("T27 (Pass 3 5-reader regressions — local hard stop vs ruled note, scalar Step-11 voice blockers, standalone /review isolation, appendCapRefusalStop permanence, sanitized Catch #14 & cross-commit run, persisted symlink/path locks, Step-9.4 voice promotion, tri-state hydrateExternalPrHistory, cmdStop machine codes & public path scrub, cmdCarry CLI, computeActiveReviewSeconds & stateless elapsed env)", () => {
    // 1. unresolvedCapStopAt blocks local explicit_human_stop unconditionally even when its blocker is ruled via gstack-approvals, and blocks on external_prior_hard_stop_locked
    const fxLoc = makeParityRepo("feat/t27-local-hard-stop-vs-rule");
    const l1 = fxLoc.commitFile("a.ts", "export const a = 1;\n", "l1");
    const tNow = new Date().toISOString();
    fxLoc.appendReviewRow(mkVerifiedRow({
      pass: 1, head: l1.head, tree: l1.tree, ts: tNow,
      findings: [{ root_cause_id: "a.ts:1:sec", severity: "high", blocking: true, action: "open", path: "a.ts", line: 1, summary: "sec", evidence: { reproducer_type: "test_case", reference: "test/a.ts", revision_sha: l1.head } }],
    }));
    fs.mkdirSync(path.dirname(fxLoc.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxLoc.ledgerPath(), JSON.stringify({
      v: 1, branch: fxLoc.branch, slug: fxLoc.slug, updated_at: tNow,
      rounds: [{ id: "r1", round_kind: "full", source: "dispatch", head: l1.head, tree: l1.tree, wtree: l1.tree, started_at: tNow, completed_at: tNow, status: "issues_found", blocking_open: ["a.ts:1:sec"], evidence_paths: [] }],
      stops: [],
    }, null, 2) + "\n");
    branchRounds.recordBranchStop(fxLoc.repoDir, fxLoc.env, {
      run: "human-stop-1", head: l1.head, tree: l1.tree, passes: 1, unresolvedBlockers: ["a.ts:1:sec"], reason: "Human stop: architecture rejected", explicitHumanStop: true,
    });
    const ruleAdd = spawnSync("bun", [...bunIsolationArgs(), APPROVALS_BIN, "rule", "--finding", "a.ts:1:sec", "--by", "Maintainer", "--reason", "waived for test", "--words", "waived for test", "--head", l1.head], { cwd: fxLoc.repoDir, env: fxLoc.env, encoding: "utf8", timeout: 30_000 });
    expect(ruleAdd.status, String(ruleAdd.stderr)).toBe(0);
    const capLoc = branchRounds.unresolvedCapStopAt(fxLoc.repoDir, fxLoc.env, { branch: fxLoc.branch, head: l1.head, tree: l1.tree, base: "main" });
    expect(capLoc.blocked).toBe(true);
    if (capLoc.blocked) expect(capLoc.reason).toContain("stop_retroactive_unlock_forbidden");

    const fxExtHard = makeParityRepo("feat/t27-ext-hard-stop-unresolved");
    const eh1 = fxExtHard.commitFile("b.ts", "export const b = 1;\n", "eh1");
    fs.mkdirSync(path.dirname(fxExtHard.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxExtHard.ledgerPath(), JSON.stringify({
      v: 1, branch: fxExtHard.branch, slug: fxExtHard.slug, updated_at: tNow,
      external_prior_stop_locked: true, external_prior_hard_stop_locked: true,
      rounds: [], stops: [],
    }, null, 2) + "\n");
    expect(branchRounds.unresolvedCapStopAt(fxExtHard.repoDir, fxExtHard.env, { branch: fxExtHard.branch, head: eh1.head, tree: eh1.tree, base: "main" }).blocked).toBe(true);

    // 2. Non-clean scalar Step-11 voice rows (findings:2 critical:1 AND findings:0 critical:1) fail closed in resolveRowFindingsIfDerived & reconcileRounds; non-numeric issues_open fails closed
    const fxVoice = makeParityRepo("feat/t27-scalar-voice-fail-closed");
    const v1 = fxVoice.commitFile("v.ts", "export const v = 1;\n", "v1");
    const v2 = fxVoice.commitFile("v.ts", "export const v = 2;\n", "v2");
    fxVoice.appendReviewRow(mkVerifiedRow({ pass: 1, head: v1.head, tree: v1.tree, ts: tNow, status: "clean", findings: [] }));
    fxVoice.appendReviewRow({ skill: "codex-review", via: "ship", pass: 1, commit_full: v1.head, tree: v1.tree, status: "issues_found", completed: true, findings: 2, critical: 1, timestamp: tNow });
    fxVoice.appendReviewRow(mkVerifiedRow({ pass: 2, head: v2.head, tree: v2.tree, ts: tNow, status: "clean", findings: [] }));
    fxVoice.appendReviewRow({ skill: "codex-review", via: "ship", pass: 2, commit_full: v2.head, tree: v2.tree, status: "issues_found", completed: true, findings: 0, critical: 1, timestamp: tNow });
    fs.mkdirSync(path.dirname(fxVoice.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxVoice.ledgerPath(), JSON.stringify({
      v: 1, branch: fxVoice.branch, slug: fxVoice.slug, updated_at: tNow,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: v1.head, tree: v1.tree, wtree: v1.tree, started_at: tNow, completed_at: tNow, status: "clean", blocking_open: [], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: v2.head, tree: v2.tree, wtree: v2.tree, started_at: tNow, completed_at: tNow, status: "clean", blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const vSum = fxVoice.readSummary();
    expect(vSum.evidence.valid).toBe(false);
    expect(branchRounds.unresolvedCapStopAt(fxVoice.repoDir, fxVoice.env, { branch: fxVoice.branch, head: v2.head, tree: v2.tree, base: "main" }).blocked).toBe(true);
    expect(resolveAuthoritativeRowFindings({ skill: "review", via: "ship", status: "clean", findings: 0, issues_open: "2 blocking" }, fxVoice.stateRoot, fxVoice.repoDir)).toEqual({ ok: false, reason: "review_row_invalid_status_or_counts" });

    // 3. Modern standalone /review (via omitted, review_binding present, array findings) cannot hijack dispatched /ship rounds
    const fxSa = makeParityRepo("feat/t27-standalone-review-isolated");
    const sa1 = fxSa.commitFile("sa.ts", "export const sa = 1;\n", "sa1");
    fxSa.appendReviewRow({
      skill: "review", pass: 1, commit_full: sa1.head, tree: sa1.tree, status: "clean", completed: true, findings: [],
      review_binding: { state: "verified", start_wtree: sa1.tree, end_wtree: sa1.tree }, timestamp: tNow,
    });
    fs.mkdirSync(path.dirname(fxSa.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxSa.ledgerPath(), JSON.stringify({
      v: 1, branch: fxSa.branch, slug: fxSa.slug, updated_at: tNow,
      rounds: [{ id: "r1", round_kind: "full", source: "dispatch", head: sa1.head, tree: sa1.tree, wtree: sa1.tree, started_at: tNow, status: "in_progress", blocking_open: [], evidence_paths: [] }],
      stops: [],
    }, null, 2) + "\n");
    const saSum = fxSa.readSummary();
    expect(saSum.records[0]!.status).toBe("in_progress");
    expect(saSum.evidence.valid).toBe(false);
    const saScan = scanAuthoritativeReviewLog(fxSa.reviewLogPath(), fxSa.stateRoot, fxSa.repoDir, { fixCommits: new Set([sa1.head]), fixTrees: new Set([sa1.tree]), env: fxSa.env });
    expect(saScan.ok).toBe(true);
    expect(saScan.rounds.length).toBe(0);

    // 4. appendCapRefusalStop persists permanent stop_objective_elapsed_ceiling and distinct machine-local cost ceiling after bare PR_ROUND_CAP on same (head, tree)
    const fxCap = makeParityRepo("feat/t27-cap-refusal-perm-dedup");
    branchRounds.recordCapRefusal(fxCap.repoDir, fxCap.env, { reason: "PR_ROUND_CAP" });
    branchRounds.recordCapRefusal(fxCap.repoDir, fxCap.env, { reason: "PR_ROUND_CAP: (convergence stopped (stop_objective_cost_ceiling: objective_cost_ceiling_reached))" });
    expect(fxCap.readLedger().stops.some((st) => (st.reason ?? "").includes("stop_objective_cost_ceiling"))).toBe(true);
    branchRounds.recordCapRefusal(fxCap.repoDir, fxCap.env, { reason: "PR_ROUND_CAP: (convergence stopped (stop_objective_elapsed_ceiling: objective_elapsed_ceiling_reached))" });
    expect(fxCap.readLedger().stops.some((st) => isPermanentConvergenceStop(st))).toBe(true);

    // 5. isLegacyReasonlessCapStopReconciled sanitizes branch name, enforces head/tree agreement over run, and never depends on the pass count
    const hA = "a".repeat(40), tA = "b".repeat(40), hB = "c".repeat(40), tB = "d".repeat(40);
    expect(isLegacyReasonlessCapStopReconciled(
      { mark: "stop", head: hA, tree: tA, run: "run-1", review_loop: { passes: 2, blocking_found: 1, rounds: 2 } },
      [{ source: "cap-refusal", head: hA, tree: tA, run: "run-1", reason: "PR_ROUND_CAP: branch=feat/fixed2-migration working_tree_dirty", transient_refusal: true }],
    )).toBe(false);
    expect(isLegacyReasonlessCapStopReconciled(
      { mark: "stop", head: hB, tree: tB, run: "run-1", review_loop: { passes: 2, blocking_found: 1, rounds: 2 } },
      [{ source: "cap-refusal", head: hA, tree: tA, run: "run-1", reason: "PR_ROUND_CAP: review_cap_mode=fixed2", reversible_opt_out: true }],
    )).toBe(false);
    expect(isLegacyReasonlessCapStopReconciled(
      { mark: "stop", head: hA, tree: tA, run: "run-1", review_loop: { passes: 3, blocking_found: 1, rounds: 3 } },
      [{ source: "cap-refusal", head: hA, tree: tA, run: "run-1", reason: "PR_ROUND_CAP: review_cap_mode=fixed2", reversible_opt_out: true }],
    )).toBe(true);

    // 6. PERMANENT_CONVERGENCE_STOP_RE covers persisted symlink/path-unsafe/invalid_project_slug fail-closed stops
    for (const reason of [
      "convergence fail-closed: persisted_state_symlink_or_oversize",
      "convergence fail-closed: persisted_state_path_unsafe",
      "convergence fail-closed: invalid_project_slug",
    ]) {
      expect(isPermanentConvergenceStop({ source: "cap-refusal", reason, rounds: 2 }), reason).toBe(true);
      expect(isAttemptScopedStopReason(reason), reason).toBe(false);
    }

    // 7. pinStep9FindingsVoiceClass blocks caller-forged raised_by:targeted; reconcileScannedVoiceRows promotes corroborated Step-9.4 Step-11 copies
    const pinned = pinStep9FindingsVoiceClass([{ root_cause_id: "rc-t", raised_by: "targeted" }]);
    expect(pinned[0]!._voice_class).toBe("step9");
    const fxProm = makeParityRepo("feat/t27-step94-voice-promo");
    const p1 = fxProm.commitFile("p.ts", "export const p = 1;\n", "p1");
    const p2 = fxProm.commitFile("p.ts", "export const p = 2;\n", "p2");
    const p1Iso = new Date(Date.now() - 120_000).toISOString();
    const p2Iso = new Date(Date.now() - 30_000).toISOString();
    fxProm.appendReviewRow(mkVerifiedRow({
      pass: 1, head: p1.head, tree: p1.tree, ts: p1Iso,
      findings: [
        { root_cause_id: "p-r1-1", severity: "high", blocking: true, action: "open", path: "p.ts", line: 1, summary: "r1 1", evidence: { reproducer_type: "test_case", reference: "test/p1.ts", revision_sha: p1.head } },
        { root_cause_id: "p-r1-2", severity: "high", blocking: true, action: "open", path: "p.ts", line: 2, summary: "r1 2", evidence: { reproducer_type: "test_case", reference: "test/p2.ts", revision_sha: p1.head } },
      ],
    }));
    fxProm.appendReviewRow(mkVerifiedRow({
      pass: 2, head: p2.head, tree: p2.tree, ts: p2Iso,
      findings: [
        { root_cause_id: "p-r1-1", severity: "high", blocking: true, action: "closed", status: "verified_closed", path: "p.ts", line: 1, summary: "r1 1", evidence: { reproducer_type: "test_case", reference: "test/p1.ts", revision_sha: p2.head } },
        { root_cause_id: "p-r1-2", severity: "high", blocking: true, action: "closed", status: "verified_closed", path: "p.ts", line: 2, summary: "r1 2", evidence: { reproducer_type: "test_case", reference: "test/p2.ts", revision_sha: p2.head } },
        { root_cause_id: "p-r2-s9", severity: "high", blocking: true, action: "open", path: "p.ts", line: 3, summary: "s9", evidence: { reproducer_type: "test_case", reference: "test/p3.ts", revision_sha: p2.head } },
        { root_cause_id: "p-r2-ov-1", severity: "high", blocking: true, action: "open", raised_by: "outside-voice", path: "p.ts", line: 4, summary: "ov1", evidence: { reproducer_type: "test_case", reference: "test/ov1.ts", revision_sha: p2.head } },
        { root_cause_id: "p-r2-ov-2", severity: "high", blocking: true, action: "open", raised_by: "outside-voice", path: "p.ts", line: 5, summary: "ov2", evidence: { reproducer_type: "test_case", reference: "test/ov2.ts", revision_sha: p2.head } },
      ],
    }));
    fxProm.appendReviewRow({
      skill: "codex-review", via: "ship", pass: 2, commit_full: p2.head, tree: p2.tree, status: "issues_found", completed: true,
      outside_status: "completed", outside_provider: "anthropic", review_binding: { state: "verified", start_wtree: p2.tree, end_wtree: p2.tree }, timestamp: p2Iso,
      findings: [
        { root_cause_id: "p-r2-ov-1", severity: "high", blocking: true, action: "open", path: "p.ts", line: 4, summary: "ov1", evidence: { reproducer_type: "test_case", reference: "test/ov1.ts", revision_sha: p2.head } },
        { root_cause_id: "p-r2-ov-2", severity: "high", blocking: true, action: "open", path: "p.ts", line: 5, summary: "ov2", evidence: { reproducer_type: "test_case", reference: "test/ov2.ts", revision_sha: p2.head } },
      ],
    });
    fs.mkdirSync(path.dirname(fxProm.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxProm.ledgerPath(), JSON.stringify({
      v: 1, branch: fxProm.branch, slug: fxProm.slug, updated_at: p2Iso,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: p1.head, tree: p1.tree, wtree: p1.tree, started_at: p1Iso, completed_at: p1Iso, status: "issues_found", blocking_open: ["p-r1-1"], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: p2.head, tree: p2.tree, wtree: p2.tree, started_at: p2Iso, completed_at: p2Iso, status: "issues_found", blocking_open: ["p-r2-s9", "p-r2-ov-1", "p-r2-ov-2"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const promGate = evaluateLiveConvergenceGate(fxProm.repoDir, fxProm.env, { summary: fxProm.readSummary(), ledger: fxProm.readLedger() });
    expect(promGate.allowed, promGate.reason).toBe(true);

    // 8. Range-restricted range_base pass does NOT auto-close legacy-preupgrade unknown-path blockers on an unrelated edit
    const fxLeg = makeParityRepo("feat/t27-legacy-range-base-no-autoclose");
    const lg1 = fxLeg.commitFile("a.ts", "export const a = 1;\n", "lg1");
    const lg2 = fxLeg.commitFile("unrelated.ts", "export const u = 1;\n", "lg2");
    fxLeg.appendReviewRow({ skill: "review", via: null, pass: 1, commit_full: lg1.head, status: "issues_found", completed: true, findings: 3, timestamp: p1Iso });
    fxLeg.appendReviewRow({ ...mkVerifiedRow({ pass: 2, head: lg2.head, tree: lg2.tree, ts: p2Iso, status: "clean", findings: [] }), range_base: lg1.head });
    fs.mkdirSync(path.dirname(fxLeg.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxLeg.ledgerPath(), JSON.stringify({
      v: 1, branch: fxLeg.branch, slug: fxLeg.slug, updated_at: p2Iso,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: lg1.head, tree: lg1.tree, wtree: lg1.tree, started_at: p1Iso, completed_at: p1Iso, status: "issues_found", blocking_open: [], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: lg2.head, tree: lg2.tree, wtree: lg2.tree, started_at: p2Iso, completed_at: p2Iso, status: "clean", blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const legGate = evaluateLiveConvergenceGate(fxLeg.repoDir, fxLeg.env, { summary: fxLeg.readSummary(), ledger: fxLeg.readLedger() });
    expect(legGate.allowed, legGate.reason).toBe(true);
    expect(legGate.decision?.can_ship).toBe(false);
    expect(legGate.decision?.decision).toBe("allow_converging_continue");
    expect(legGate.advisorySignals).toContain("unaccounted_prior_blocker");

    // 9. hydrateExternalPrHistory with stubbed gh: tri-state external_prior_hard_stop_locked=false lets read_only_review pass without opts.hosted; clearLegacyStopLock clears stale pre-upgrade lock; opts.readOnly=true on <cap does not fall into mode:normal
    const fxHyd = makeParityRepo("feat/t27-hydrate-tristate");
    spawnSync("git", ["remote", "add", "origin", "https://github.com/example/t27-hyd.git"], { cwd: fxHyd.repoDir, encoding: "utf8", timeout: 10_000 });
    const h1 = fxHyd.commitFile("h.ts", "export const h = 1;\n", "h1");
    const h2 = fxHyd.commitFile("h.ts", "export const h = 2;\n", "h2");
    const fakeBin = path.join(fxHyd.root, "fake-bin");
    fs.mkdirSync(fakeBin, { recursive: true });
    const bareBodyJson = JSON.stringify([{
      number: 77, state: "OPEN",
      body: ["## Summary", "", "Bare stop.", "", "```gstack-receipt-runs", JSON.stringify({ head: h1.head, tree: h1.tree, run: "run-bare", at: p1Iso, mark: "stop", review_loop: { passes: 2, blocking_found: 1, deferred: 0, rounds: 2 } }), "```"].join("\n"),
    }]);
    const bareJsonPath = path.join(fakeBin, "gh-out.json");
    fs.writeFileSync(bareJsonPath, bareBodyJson);
    fs.writeFileSync(path.join(fakeBin, "gh"), "#!/usr/bin/env bash\ncat " + JSON.stringify(bareJsonPath) + "\n", { mode: 0o755 });
    const envWithGh = { ...fxHyd.env, PATH: fakeBin + ":" + (process.env.PATH ?? "") };
    const hyd = branchRounds.hydrateExternalPrHistory(fxHyd.repoDir, "main", envWithGh);
    expect(hyd.hosted?.hasStopLock).toBe(false);
    expect(hyd.hosted?.hasHardStopLock).toBe(false);
    expect(JSON.parse(fs.readFileSync(hyd.summary!.file, "utf8")).external_prior_hard_stop_locked).toBe(false);
    const authRo = spawnSync("bun", [...bunIsolationArgs(), APPROVALS_BIN, "add", "--ask", "ro", "--words", "approve ro h2", "--by", "Maintainer", "--scope", "read_only_review " + h2.head, "--outcome", "approved"], { cwd: fxHyd.repoDir, env: fxHyd.env, encoding: "utf8", timeout: 30_000 });
    expect(authRo.status, String(authRo.stderr)).toBe(0);
    const roNoHosted = branchRounds.evaluateDispatchGate(fxHyd.repoDir, fxHyd.env, { base: "main", kind: "plan", nextStep: "full", readOnly: true });
    expect(roNoHosted?.allowed, roNoHosted?.reason).toBe(true);
    expect(roNoHosted?.mode).toBe("read-only-verify");

    const fxClr = makeParityRepo("feat/t27-hydrate-clear-legacy");
    spawnSync("git", ["remote", "add", "origin", "https://github.com/example/t27-clr.git"], { cwd: fxClr.repoDir, encoding: "utf8", timeout: 10_000 });
    const cl1 = fxClr.commitFile("cl.ts", "export const cl = 1;\n", "cl1");
    branchRounds.recordExternalPrHistory(fxClr.repoDir, fxClr.env, { hasStopLock: true });
    expect(fxClr.readSummary().external_prior_stop_locked).toBe(true);
    const fakeBin2 = path.join(fxClr.root, "fake-bin2");
    fs.mkdirSync(fakeBin2, { recursive: true });
    const attJsonPath = path.join(fakeBin2, "gh-out.json");
    fs.writeFileSync(attJsonPath, JSON.stringify([{
      number: 78, state: "OPEN",
      body: ["## Summary", "", "Attempt stop.", "", "```gstack-receipt-runs", JSON.stringify({ head: cl1.head, tree: cl1.tree, run: "run-att", at: p1Iso, mark: "stop", reason: "stop_risk_escalation", review_loop: { passes: 2, blocking_found: 1, deferred: 0, rounds: 2 } }), "```"].join("\n"),
    }]));
    fs.writeFileSync(path.join(fakeBin2, "gh"), "#!/usr/bin/env bash\ncat " + JSON.stringify(attJsonPath) + "\n", { mode: 0o755 });
    const hydClr = branchRounds.hydrateExternalPrHistory(fxClr.repoDir, "main", { ...fxClr.env, PATH: fakeBin2 + ":" + (process.env.PATH ?? "") });
    expect(hydClr.summary?.external_prior_stop_locked).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(hydClr.summary!.file, "utf8")).external_prior_stop_locked).toBeUndefined();

    const fxRoLt = makeParityRepo("feat/t27-ro-lt-cap");
    const lt1 = fxRoLt.commitFile("lt.ts", "export const lt = 1;\n", "lt1");
    const ltBody = ["## Summary", "", "Bare stop on <cap.", "", "```gstack-receipt-runs", JSON.stringify({ head: lt1.head, tree: lt1.tree, run: "run-lt", at: p1Iso, mark: "stop", review_loop: { passes: 2, blocking_found: 1, deferred: 0, rounds: 2 } }), "```"].join("\n");
    const ltAuth = spawnSync("bun", [...bunIsolationArgs(), APPROVALS_BIN, "add", "--ask", "ro", "--words", "approve ro lt1", "--by", "Maintainer", "--scope", "read_only_review " + lt1.head, "--outcome", "approved"], { cwd: fxRoLt.repoDir, env: fxRoLt.env, encoding: "utf8", timeout: 30_000 });
    expect(ltAuth.status, String(ltAuth.stderr)).toBe(0);
    const roLtGate = branchRounds.evaluateDispatchGate(fxRoLt.repoDir, fxRoLt.env, { base: "main", kind: "plan", nextStep: "full", readOnly: true, prBody: ltBody });
    expect(roLtGate?.allowed).toBe(true);
    expect(roLtGate?.mode).toBe("read-only-verify");

    // 10. cmdStop canonical machine reason -> NOT explicit_human_stop; auto-inherited manifest path scrubbed on public repo; real cmdCarry CLI exits 3 on permanent stop
    const fxCmd = makeParityRepo("feat/t27-cmdstop-and-carry-cli");
    const cm1 = fxCmd.commitFile("cm.ts", "export const cm = 1;\n", "cm1");
    fxCmd.appendReviewRow(mkVerifiedRow({ pass: 1, head: cm1.head, tree: cm1.tree, ts: new Date().toISOString(), status: "issues_found", findings: [{ root_cause_id: "cm.ts:1:bug", severity: "high", blocking: true, action: "open", path: "cm.ts", line: 1, summary: "bug", evidence: { reproducer_type: "test_case", reference: "test/cm.ts", revision_sha: cm1.head } }] }));
    const cmBody = path.join(fxCmd.root, "cm-pr.md");
    fs.writeFileSync(cmBody, "## Summary\n\nT27 cmdStop.\n");
    const mStop = spawnSync("bun", [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", cmBody, "--run", "m-stop-1", "--since", new Date(Date.now() - 60_000).toISOString(), "--reason", "stop_risk_escalation: risk_escalation_detected"], { cwd: fxCmd.repoDir, env: { ...fxCmd.env, GSTACK_REPO_VISIBILITY: "public" }, encoding: "utf8", timeout: 30_000 });
    expect(mStop.status, String(mStop.stderr)).toBe(0);
    expect(receiptRuns(fs.readFileSync(cmBody, "utf8")).at(-1)?.explicit_human_stop).toBeUndefined();

    const fxPub = makeParityRepo("feat/t27-cmdstop-inherited-path");
    const pb1 = fxPub.commitFile("pb.ts", "export const pb = 1;\n", "pb1");
    fxPub.appendReviewRow(mkVerifiedRow({ pass: 1, head: pb1.head, tree: pb1.tree, ts: new Date().toISOString(), status: "issues_found", findings: [{ root_cause_id: "pb.ts:1:bug", severity: "high", blocking: true, action: "open", path: "pb.ts", line: 1, summary: "bug", evidence: { reproducer_type: "test_case", reference: "test/pb.ts", revision_sha: pb1.head } }] }));
    const fakeHostPath = "/home/" + "runner/.capy/work/p1/pass-manifest.json";
    branchRounds.recordCapRefusal(fxPub.repoDir, fxPub.env, { reason: "unconsumed_review_starts: manifest " + fakeHostPath + " does not match" });
    const pbBody = path.join(fxPub.root, "pb-pr.md");
    fs.writeFileSync(pbBody, "## Summary\n\nPublic inherited stop.\n");
    const pubStop = spawnSync("bun", [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", pbBody, "--run", "pub-1", "--since", new Date(Date.now() - 60_000).toISOString()], { cwd: fxPub.repoDir, env: { ...fxPub.env, GSTACK_REPO_VISIBILITY: "public" }, encoding: "utf8", timeout: 30_000 });
    expect(pubStop.status, String(pubStop.stderr)).toBe(0);
    expect(fs.readFileSync(pbBody, "utf8")).not.toContain("/home/");

    const fxCy = makeParityRepo("feat/t27-carry-cli-refusal");
    const cy1 = fxCy.commitFile("app.ts", "export const x = 1;\n", "cy1");
    const cy2 = fxCy.commitFile("docs/note.md", "note\n", "cy2");
    const cyBody = path.join(fxCy.root, "cy-pr.md");
    fs.writeFileSync(cyBody, [
      "## Summary", "", "Carry refusal CLI.", "",
      "```gstack-ship-receipt",
      JSON.stringify({ schema_version: 1, head: cy1.head, tree: cy1.tree, base: "main", run: "cy-pre", review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }, review_depth: { depth: "standard", runtime_lines: 1, reasons: [] } }),
      "```", "",
      "```gstack-receipt-runs",
      JSON.stringify({ head: cy1.head, tree: cy1.tree, run: "cy-perm", at: tNow, mark: "stop", reason: "Human stop: architecture rejected", explicit_human_stop: true, review_loop: { passes: 1, blocking_found: 1, deferred: 0, rounds: 1 } }),
      "```",
    ].join("\n"));
    const carryRun = spawnSync("bun", [...bunIsolationArgs(), RECEIPT_BIN, "carry", "--body", cyBody, "--base", "main", "--head", cy2.head, "--dry-run"], { cwd: fxCy.repoDir, env: fxCy.env, encoding: "utf8", timeout: 30_000 });
    expect(carryRun.status, String(carryRun.stdout) + String(carryRun.stderr)).toBe(3);

    // 11. computeActiveReviewSeconds caps superseded non-tail in_progress records while tail in_progress still hits 24h; evaluateStatelessContinuationPolicy rejects invalid GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS
    const nowAct = Date.now();
    const nonTailSec = computeActiveReviewSeconds([
      { id: "r1", round_kind: "full", head: hA, tree: tA, started_at: new Date(nowAct - 25 * 3600_000).toISOString(), status: "in_progress", blocking_open: [] },
      { id: "r2", round_kind: "full", head: hB, tree: tB, started_at: new Date(nowAct - 60_000).toISOString(), completed_at: new Date(nowAct).toISOString(), status: "clean", blocking_open: [] },
    ], nowAct);
    expect(nonTailSec).toBe(MAX_UNKNOWN_ORPHAN_SECONDS + 60);
    expect(nonTailSec).toBeLessThan(24 * 3600);
    const tailActiveSec = computeActiveReviewSeconds([
      { id: "r1", round_kind: "full", head: hA, tree: tA, started_at: new Date(nowAct - 25 * 3600_000).toISOString(), status: "in_progress", blocking_open: [] },
    ], nowAct);
    expect(tailActiveSec).toBeGreaterThanOrEqual(25 * 3600);
    const statelessBad = evaluateStatelessContinuationPolicy({ GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "0" }, { nextPass: 3 });
    expect(statelessBad.allowed).toBe(false);
    expect(statelessBad.reason).toContain("GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS");
  }, 60_000);

  test("T28 (Non-tail orphan timer cap, crashed-reader activity, tail judgedClean, superseded_attempts started_at, targeted pinning, soft-stop non-escalation, cmdStop reversibleOptOut gating & Windows/root path redaction)", () => {
    const nowMs = Date.now();
    const hA = "1".repeat(40), hB = "2".repeat(40);
    const tA = "a".repeat(40), tB = "b".repeat(40);

    // (a) 25h orphan non-tail fixture (no manifest) vs overnight control vs single silent tail 25h vs tail judgedClean
    const fxOrph = makeParityRepo("feat/t28-non-tail-orphan-timer");
    const or1 = fxOrph.commitFile("orph.ts", "export const o = 1;\n", "or1");
    const or2 = fxOrph.commitFile("orph.ts", "export const o = 2;\n", "or2");
    const t25hAgo = new Date(nowMs - 25 * 3600_000).toISOString();
    const t25hPlus60 = new Date(nowMs - 25 * 3600_000 + 60_000).toISOString();
    const t60sAgo = new Date(nowMs - 60_000).toISOString();
    const tNowIso = new Date(nowMs).toISOString();

    const orphanRecords = [
      { id: "r1-orphan", round_kind: "full" as const, source: "dispatch" as const, head: or1.head, tree: or1.tree, wtree: or1.tree, started_at: t25hAgo, status: "in_progress" as const, blocking_open: [], evidence_paths: [] },
      { id: "r2-clean", round_kind: "full" as const, source: "dispatch" as const, head: or2.head, tree: or2.tree, wtree: or2.tree, started_at: t60sAgo, completed_at: tNowIso, status: "clean" as const, blocking_open: [], evidence_paths: [] },
    ];
    expect(computeActiveReviewSeconds(orphanRecords, nowMs)).toBe(MAX_UNKNOWN_ORPHAN_SECONDS + 60);
    fs.mkdirSync(path.dirname(fxOrph.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxOrph.ledgerPath(), JSON.stringify({
      v: 1, branch: fxOrph.branch, slug: fxOrph.slug, updated_at: tNowIso,
      rounds: orphanRecords, stops: [],
    }, null, 2) + "\n");
    const orphGuard = checkActiveConvergenceGuard(fxOrph.repoDir, fxOrph.env, {
      summary: fxOrph.readSummary(), ledger: fxOrph.readLedger(),
      effectiveRound: 3, cleanUnchangedTree: true, nowMs,
    });
    expect(orphGuard.allowed, orphGuard.reason).toBe(true);

    // When r2 starts sooner than MAX_UNKNOWN_ORPHAN_SECONDS after r1, cap tightly at r2.started_at
    const tightOrphanSec = computeActiveReviewSeconds([
      { id: "r1", round_kind: "full", head: hA, tree: tA, started_at: new Date(nowMs - 660_000).toISOString(), status: "in_progress", blocking_open: [] },
      { id: "r2", round_kind: "full", head: hB, tree: tB, started_at: t60sAgo, completed_at: tNowIso, status: "clean", blocking_open: [] },
    ], nowMs);
    expect(tightOrphanSec).toBe(660);

    // Overnight control: [r1-done 60s (25h ago), r2-clean 60s] stays exact 120s
    const overnightControlSec = computeActiveReviewSeconds([
      { id: "r1-done", round_kind: "full", head: or1.head, tree: or1.tree, started_at: t25hAgo, completed_at: t25hPlus60, status: "clean", blocking_open: [] },
      { id: "r2-clean", round_kind: "full", head: or2.head, tree: or2.tree, started_at: t60sAgo, completed_at: tNowIso, status: "clean", blocking_open: [] },
    ], nowMs);
    expect(overnightControlSec).toBe(120);

    // Mere silence does NOT establish abandonment: single silent tail in_progress 25h old accrues 25h; continues by default and hits explicit 24h owner ceiling
    const silentTailRecords = [
      { id: "r1-tail", round_kind: "full" as const, source: "dispatch" as const, head: or2.head, tree: or2.tree, wtree: or2.tree, started_at: t25hAgo, status: "in_progress" as const, blocking_open: [], evidence_paths: [] },
    ];
    expect(computeActiveReviewSeconds(silentTailRecords, nowMs)).toBe(25 * 3600);
    fs.writeFileSync(fxOrph.ledgerPath(), JSON.stringify({
      v: 1, branch: fxOrph.branch, slug: fxOrph.slug, updated_at: tNowIso,
      rounds: silentTailRecords, stops: [],
    }, null, 2) + "\n");
    const tailGuardDefault = checkActiveConvergenceGuard(fxOrph.repoDir, fxOrph.env, {
      summary: fxOrph.readSummary(), ledger: fxOrph.readLedger(),
      effectiveRound: 3, cleanUnchangedTree: true, nowMs,
    });
    expect(tailGuardDefault.allowed).toBe(true);
    const tailGuardExplicit = checkActiveConvergenceGuard(fxOrph.repoDir, { ...fxOrph.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "24" }, {
      summary: fxOrph.readSummary(), ledger: fxOrph.readLedger(),
      effectiveRound: 3, cleanUnchangedTree: true, nowMs,
    });
    expect(tailGuardExplicit.allowed).toBe(false);
    expect(tailGuardExplicit.reason).toContain("reached ceiling (24h)");

    // Unfinalized tail judgedClean round awaiting Step 11: reconcileRounds keeps completed_at unset (preserving Step-11 manifest finality) while computeActiveReviewSeconds STILL accrues [started_at, nowMs]
    const jcDir = path.join(fxOrph.root, "judged-clean-pass");
    fs.mkdirSync(jcDir, { recursive: true });
    const jcLedger = path.join(jcDir, "review-ledger.jsonl");
    const jcMerged = path.join(jcDir, "merged.jsonl");
    fs.writeFileSync(path.join(jcDir, "pass-manifest.json"), JSON.stringify({ readers: [{ role: "specialist", stage: "specialists", state: "collected" }] }));
    fs.writeFileSync(jcLedger, JSON.stringify({ event: "judge", ok: true, at: new Date(nowMs - 5 * 60_000).toISOString() }) + "\n");
    fs.writeFileSync(jcMerged, "");
    fs.writeFileSync(fxOrph.ledgerPath(), JSON.stringify({
      v: 1, branch: fxOrph.branch, slug: fxOrph.slug, updated_at: tNowIso,
      rounds: [
        { id: "r-jc", round_kind: "full", source: "dispatch", out: jcDir, ledger: jcLedger, merged: jcMerged, head: or2.head, tree: or2.tree, wtree: or2.tree, started_at: new Date(nowMs - 10 * 60_000).toISOString(), status: "in_progress", blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const jcSum = fxOrph.readSummary();
    expect(jcSum.records[0]!.status).toBe("clean");
    expect(jcSum.records[0]!.completed_at).toBeUndefined();
    expect(computeActiveReviewSeconds(jcSum.records, nowMs)).toBe(600);
    // And a hung 25h tail judgedClean awaiting Step 11 still hits the 24h ceiling
    const jc25h = [{ ...jcSum.records[0]!, started_at: t25hAgo }];
    expect(computeActiveReviewSeconds(jc25h, nowMs)).toBe(25 * 3600);

    // Retry-incomplete records started_at on superseded_attempts and counts bounded prior work without 25h overnight lock
    const fxRetry = makeParityRepo("feat/t28-retry-superseded-started");
    const rt1 = fxRetry.commitFile("rt.ts", "export const rt = 1;\n", "rt1");
    const failDir = path.join(fxRetry.root, "p1-fail");
    const retryDir = path.join(fxRetry.root, "p1-retry");
    fs.mkdirSync(failDir, { recursive: true });
    fs.mkdirSync(retryDir, { recursive: true });
    const failStartIso = new Date(nowMs - 20 * 60_000).toISOString();
    fs.writeFileSync(path.join(failDir, "pass-manifest.json"), JSON.stringify({ readers: [{ role: "specialist", stage: "specialists", state: "failed", state_at: new Date(nowMs - 15 * 60_000).toISOString() }] }));
    fs.mkdirSync(path.dirname(fxRetry.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxRetry.ledgerPath(), JSON.stringify({
      v: 1, branch: fxRetry.branch, slug: fxRetry.slug, updated_at: failStartIso,
      rounds: [{ id: "r1-fail", pass_id: "p1", round_kind: "full", source: "dispatch", out: failDir, ledger: path.join(failDir, "review-ledger.jsonl"), merged: path.join(failDir, "merged.jsonl"), head: rt1.head, tree: rt1.tree, wtree: rt1.tree, started_at: failStartIso, status: "in_progress", blocking_open: [], evidence_paths: [] }],
      stops: [],
    }, null, 2) + "\n");
    const retried = branchRounds.recordDispatchedRound(fxRetry.repoDir, fxRetry.env, {
      out: retryDir, passId: "p1-retry", ledger: path.join(retryDir, "review-ledger.jsonl"), merged: path.join(retryDir, "merged.jsonl"), base: "main",
    });
    expect(retried.ok).toBe(true);
    expect(retried.gate.mode).toBe("retry-incomplete");
    const retriedRound = fxRetry.readLedger().rounds[0]!;
    expect(retriedRound.superseded_attempts?.[0]?.started_at).toBe(failStartIso);
    expect(computeActiveReviewSeconds([retriedRound], nowMs)).toBeGreaterThanOrEqual(300);
    // Overnight retry gap (superseded attempt started 25h ago without manifest) stays capped at MAX_UNKNOWN_ORPHAN_SECONDS
    const overnightRetrySec = computeActiveReviewSeconds([
      {
        id: "r-retry", round_kind: "full", head: rt1.head, tree: rt1.tree,
        started_at: t60sAgo, completed_at: tNowIso, status: "clean", blocking_open: [],
        superseded_attempts: [{ pass_id: "p1", started_at: t25hAgo, at: t60sAgo, reason: "incomplete_retry" }],
      },
    ], nowMs);
    expect(overnightRetrySec).toBe(MAX_UNKNOWN_ORPHAN_SECONDS + 60);

    // (b) Ordinary crashed-reader non-tail fixture (manifest w/ reader 'sent'): with & without positive timestamps + runaway active control + human stop authority
    const crashDirWithTs = path.join(fxOrph.root, "crash-with-ts");
    fs.mkdirSync(crashDirWithTs, { recursive: true });
    const t25hPlus5m = new Date(nowMs - 25 * 3600_000 + 5 * 60_000).toISOString();
    const crashLedgerWithTs = path.join(crashDirWithTs, "review-ledger.jsonl");
    fs.writeFileSync(path.join(crashDirWithTs, "pass-manifest.json"), JSON.stringify({
      readers: [{ role: "specialist-batched", stage: "specialists", state: "sent", state_at: t25hPlus5m }],
    }));
    fs.writeFileSync(crashLedgerWithTs, JSON.stringify({ event: "sent", reader: "specialist-batched", at: t25hPlus5m }) + "\n");
    const crashedWithTsRecords = [
      { id: "r1-crashed", round_kind: "full" as const, source: "dispatch" as const, out: crashDirWithTs, ledger: crashLedgerWithTs, head: or1.head, tree: or1.tree, wtree: or1.tree, started_at: t25hAgo, status: "in_progress" as const, blocking_open: [], evidence_paths: [] },
      { id: "r2-clean", round_kind: "full" as const, source: "dispatch" as const, head: or2.head, tree: or2.tree, wtree: or2.tree, started_at: t60sAgo, completed_at: tNowIso, status: "clean" as const, blocking_open: [], evidence_paths: [] },
    ];
    expect(computeActiveReviewSeconds(crashedWithTsRecords, nowMs)).toBe(360);
    fs.writeFileSync(fxOrph.ledgerPath(), JSON.stringify({ v: 1, branch: fxOrph.branch, slug: fxOrph.slug, updated_at: tNowIso, rounds: crashedWithTsRecords, stops: [] }, null, 2) + "\n");
    expect(checkActiveConvergenceGuard(fxOrph.repoDir, fxOrph.env, { summary: fxOrph.readSummary(), ledger: fxOrph.readLedger(), effectiveRound: 3, cleanUnchangedTree: true, nowMs }).allowed).toBe(true);

    // Crashed reader with bare manifest (state:'sent', no state_at, no ledger; file mtime is nowMs) MUST NOT trust mtime or lock for 24h
    const crashDirBare = path.join(fxOrph.root, "crash-bare");
    fs.mkdirSync(crashDirBare, { recursive: true });
    fs.writeFileSync(path.join(crashDirBare, "pass-manifest.json"), JSON.stringify({
      readers: [{ role: "specialist-batched", stage: "specialists", state: "sent" }],
    }));
    const crashedBareRecords = [
      { id: "r1-crashed-bare", round_kind: "full" as const, source: "dispatch" as const, out: crashDirBare, head: or1.head, tree: or1.tree, wtree: or1.tree, started_at: t25hAgo, status: "in_progress" as const, blocking_open: [], evidence_paths: [] },
      { id: "r2-clean", round_kind: "full" as const, source: "dispatch" as const, head: or2.head, tree: or2.tree, wtree: or2.tree, started_at: t60sAgo, completed_at: tNowIso, status: "clean" as const, blocking_open: [], evidence_paths: [] },
    ];
    expect(computeActiveReviewSeconds(crashedBareRecords, nowMs)).toBe(MAX_UNKNOWN_ORPHAN_SECONDS + 60);
    fs.writeFileSync(fxOrph.ledgerPath(), JSON.stringify({ v: 1, branch: fxOrph.branch, slug: fxOrph.slug, updated_at: tNowIso, rounds: crashedBareRecords, stops: [] }, null, 2) + "\n");
    expect(checkActiveConvergenceGuard(fxOrph.repoDir, fxOrph.env, { summary: fxOrph.readSummary(), ledger: fxOrph.readLedger(), effectiveRound: 3, cleanUnchangedTree: true, nowMs }).allowed).toBe(true);

    // Positive runaway negative control: non-tail pass whose ledger proves 24h55m of real events (<= r2.started_at) STILL hits 24h ceiling
    const runawayDir = path.join(fxOrph.root, "runaway-25h");
    fs.mkdirSync(runawayDir, { recursive: true });
    const runawayLedger = path.join(runawayDir, "review-ledger.jsonl");
    fs.writeFileSync(runawayLedger, JSON.stringify({ event: "output", reader: "specialist-batched", at: new Date(nowMs - 5 * 60_000).toISOString() }) + "\n");
    const runawayRecords = [
      { id: "r1-runaway", round_kind: "full" as const, source: "dispatch" as const, out: runawayDir, ledger: runawayLedger, head: or1.head, tree: or1.tree, wtree: or1.tree, started_at: t25hAgo, status: "in_progress" as const, blocking_open: [], evidence_paths: [] },
      { id: "r2-clean", round_kind: "full" as const, source: "dispatch" as const, head: or2.head, tree: or2.tree, wtree: or2.tree, started_at: t60sAgo, completed_at: tNowIso, status: "clean" as const, blocking_open: [], evidence_paths: [] },
    ];
    expect(computeActiveReviewSeconds(runawayRecords, nowMs)).toBeGreaterThanOrEqual(24 * 3600);
    fs.writeFileSync(fxOrph.ledgerPath(), JSON.stringify({ v: 1, branch: fxOrph.branch, slug: fxOrph.slug, updated_at: tNowIso, rounds: runawayRecords, stops: [] }, null, 2) + "\n");
    expect(checkActiveConvergenceGuard(fxOrph.repoDir, fxOrph.env, { summary: fxOrph.readSummary(), ledger: fxOrph.readLedger(), effectiveRound: 3, cleanUnchangedTree: true, nowMs }).allowed).toBe(true);
    expect(checkActiveConvergenceGuard(fxOrph.repoDir, { ...fxOrph.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "24" }, { summary: fxOrph.readSummary(), ledger: fxOrph.readLedger(), effectiveRound: 3, cleanUnchangedTree: true, nowMs }).allowed).toBe(false);

    // Explicit human stop still keeps full blocking authority even on clean non-tail orphan ledger
    fs.writeFileSync(fxOrph.ledgerPath(), JSON.stringify({
      v: 1, branch: fxOrph.branch, slug: fxOrph.slug, updated_at: tNowIso,
      rounds: crashedWithTsRecords,
      stops: [{ at: tNowIso, run: "human-1", head: or2.head, tree: or2.tree, rounds: 2, cap: 2, reason: "Human stop: architecture rejected", explicit_human_stop: true, unresolved_blockers: [], evidence_paths: [], source: "stop" }],
    }, null, 2) + "\n");
    const humanGuard = checkActiveConvergenceGuard(fxOrph.repoDir, fxOrph.env, { summary: fxOrph.readSummary(), ledger: fxOrph.readLedger(), effectiveRound: 3, cleanUnchangedTree: true, nowMs });
    expect(humanGuard.allowed).toBe(false);
    expect(humanGuard.reason).toContain("stop_retroactive_unlock_forbidden");

    // (c) End-to-end Step-9 raised_by:"targeted" pinning vs corroborated Step-11 voice promotion
    const fxTgt = makeParityRepo("feat/t28-targeted-pin-vs-corroborated");
    const tg1 = fxTgt.commitFile("tg.ts", "export const tg = 1;\n", "tg1");
    const tg2 = fxTgt.commitFile("tg.ts", "export const tg = 2;\n", "tg2");
    const tTg1 = new Date(nowMs - 120_000).toISOString();
    const tTg2 = new Date(nowMs - 30_000).toISOString();
    fxTgt.appendReviewRow(mkVerifiedRow({
      pass: 1, head: tg1.head, tree: tg1.tree, ts: tTg1,
      findings: [{ root_cause_id: "tg-r1-1", severity: "high", blocking: true, action: "open", path: "tg.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/tg1.ts", revision_sha: tg1.head } }],
    }));
    fxTgt.appendReviewRow(mkVerifiedRow({
      pass: 2, head: tg2.head, tree: tg2.tree, ts: tTg2,
      findings: [
        { root_cause_id: "tg-r1-1", severity: "high", blocking: true, action: "closed", status: "verified_closed", path: "tg.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/tg1.ts", revision_sha: tg2.head } },
        { root_cause_id: "tg-r2-forged-1", severity: "high", blocking: true, action: "open", raised_by: "targeted", path: "tg.ts", line: 2, evidence: { reproducer_type: "test_case", reference: "test/tg2.ts", revision_sha: tg2.head } },
        { root_cause_id: "tg-r2-forged-2", severity: "high", blocking: true, action: "open", raised_by: "targeted", path: "tg.ts", line: 3, evidence: { reproducer_type: "test_case", reference: "test/tg3.ts", revision_sha: tg2.head } },
      ],
    }));
    fs.mkdirSync(path.dirname(fxTgt.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxTgt.ledgerPath(), JSON.stringify({
      v: 1, branch: fxTgt.branch, slug: fxTgt.slug, updated_at: tTg2,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: tg1.head, tree: tg1.tree, wtree: tg1.tree, started_at: new Date(nowMs - 140_000).toISOString(), completed_at: tTg1, status: "issues_found", blocking_open: ["tg-r1-1"], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: tg2.head, tree: tg2.tree, wtree: tg2.tree, started_at: new Date(nowMs - 50_000).toISOString(), completed_at: tTg2, status: "issues_found", blocking_open: ["tg-r2-forged-1", "tg-r2-forged-2"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const uncorrobTgt = evaluateLiveConvergenceGate(fxTgt.repoDir, fxTgt.env, { summary: fxTgt.readSummary(), ledger: fxTgt.readLedger(), nowMs });
    expect(uncorrobTgt.allowed, uncorrobTgt.reason).toBe(true);
    expect(uncorrobTgt.decision?.decision).toBe("allow_converging_continue");
    expect(uncorrobTgt.decision?.can_ship).toBe(false);
    expect(uncorrobTgt.decision?.gate_results.closures_gt_new_substantive).toBe(false);
    // Uncorroborated Step-9 adversarial-native labels are also pinned to step9, whereas a matching Step-11 adversarial-review row promotes them cleanly
    const fxAdv = makeParityRepo("feat/t28-corroborated-step11-adv-promo");
    const av1 = fxAdv.commitFile("av.ts", "export const av = 1;\n", "av1");
    const av2 = fxAdv.commitFile("av.ts", "export const av = 2;\n", "av2");
    fxAdv.appendReviewRow(mkVerifiedRow({
      pass: 1, head: av1.head, tree: av1.tree, ts: tTg1,
      findings: [{ root_cause_id: "av-r1-1", severity: "high", blocking: true, action: "open", path: "av.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/av1.ts", revision_sha: av1.head } }],
    }));
    fxAdv.appendReviewRow(mkVerifiedRow({
      pass: 2, head: av2.head, tree: av2.tree, ts: tTg2,
      findings: [
        { root_cause_id: "av-r1-1", severity: "high", blocking: true, action: "closed", status: "verified_closed", path: "av.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/av1.ts", revision_sha: av2.head } },
        { root_cause_id: "av-r2-1", severity: "high", blocking: true, action: "open", raised_by: "adversarial-native", path: "av.ts", line: 2, evidence: { reproducer_type: "test_case", reference: "test/av2.ts", revision_sha: av2.head } },
        { root_cause_id: "av-r2-2", severity: "high", blocking: true, action: "open", raised_by: "adversarial-native", path: "av.ts", line: 3, evidence: { reproducer_type: "test_case", reference: "test/av3.ts", revision_sha: av2.head } },
      ],
    }));
    fs.mkdirSync(path.dirname(fxAdv.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxAdv.ledgerPath(), JSON.stringify({
      v: 1, branch: fxAdv.branch, slug: fxAdv.slug, updated_at: tTg2,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: av1.head, tree: av1.tree, wtree: av1.tree, started_at: new Date(nowMs - 140_000).toISOString(), completed_at: tTg1, status: "issues_found", blocking_open: ["av-r1-1"], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: av2.head, tree: av2.tree, wtree: av2.tree, started_at: new Date(nowMs - 50_000).toISOString(), completed_at: tTg2, status: "issues_found", blocking_open: ["av-r2-1", "av-r2-2"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const uncorrobAdv = evaluateLiveConvergenceGate(fxAdv.repoDir, fxAdv.env, { summary: fxAdv.readSummary(), ledger: fxAdv.readLedger(), nowMs });
    expect(uncorrobAdv.allowed, uncorrobAdv.reason).toBe(true);
    expect(uncorrobAdv.decision?.decision).toBe("allow_converging_continue");
    expect(uncorrobAdv.decision?.can_ship).toBe(false);
    expect(uncorrobAdv.decision?.gate_results.closures_gt_new_substantive).toBe(false);
    fxAdv.appendReviewRow({
      skill: "adversarial-review", via: "ship", pass: 2, source: "in-host", commit_full: av2.head, tree: av2.tree, status: "issues_found", completed: true,
      review_binding: { state: "verified", start_wtree: av2.tree, end_wtree: av2.tree }, timestamp: tTg2,
      findings: [
        { root_cause_id: "av-r2-1", severity: "high", blocking: true, action: "open", path: "av.ts", line: 2, evidence: { reproducer_type: "test_case", reference: "test/av2.ts", revision_sha: av2.head } },
        { root_cause_id: "av-r2-2", severity: "high", blocking: true, action: "open", path: "av.ts", line: 3, evidence: { reproducer_type: "test_case", reference: "test/av3.ts", revision_sha: av2.head } },
      ],
    });
    const corrobAdv = evaluateLiveConvergenceGate(fxAdv.repoDir, fxAdv.env, { summary: fxAdv.readSummary(), ledger: fxAdv.readLedger(), nowMs });
    expect(corrobAdv.allowed, corrobAdv.reason).toBe(true);
    expect(corrobAdv.decision?.gate_results.closures_gt_new_substantive).toBe(true);

    // (d) stop_retroactive_unlock_forbidden self-escalation prevention: refused dispatch on bare soft stop MUST NOT brick Captain read_only_review
    const fxSoft = makeParityRepo("feat/t28-soft-stop-no-self-escalation");
    const sf1 = fxSoft.commitFile("sf.ts", "export const sf = 1;\n", "sf1");
    const sf2 = fxSoft.commitFile("sf.ts", "export const sf = 2;\n", "sf2");
    fs.mkdirSync(path.dirname(fxSoft.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxSoft.ledgerPath(), JSON.stringify({
      v: 1, branch: fxSoft.branch, slug: fxSoft.slug, updated_at: tNowIso,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: sf1.head, tree: sf1.tree, wtree: sf1.tree, started_at: new Date(nowMs - 120_000).toISOString(), completed_at: new Date(nowMs - 90_000).toISOString(), status: "clean", blocking_open: [], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: sf1.head, tree: sf1.tree, wtree: sf1.tree, started_at: new Date(nowMs - 80_000).toISOString(), completed_at: new Date(nowMs - 60_000).toISOString(), status: "clean", blocking_open: [], evidence_paths: [] },
      ],
      stops: [{ at: t60sAgo, run: "bare-soft-1", head: sf1.head, tree: sf1.tree, rounds: 2, cap: 2, unresolved_blockers: ["sf.ts:1:bug"], evidence_paths: [], source: "stop" }],
    }, null, 2) + "\n");
    // Attempt an unapproved normal dispatch -> refused with stop_retroactive_unlock_forbidden
    const refusedDisp = branchRounds.recordDispatchedRound(fxSoft.repoDir, fxSoft.env, {
      out: path.join(fxSoft.root, "p3-refused"), passId: "p3", ledger: path.join(fxSoft.root, "p3-refused/review-ledger.jsonl"), merged: path.join(fxSoft.root, "p3-refused/merged.jsonl"), base: "main",
    });
    expect(refusedDisp.ok).toBe(false);
    expect(refusedDisp.gate.reason).toContain("stop_retroactive_unlock_forbidden");
    // Also exercise recordCapRefusal directly with the refusal reason
    branchRounds.recordCapRefusal(fxSoft.repoDir, fxSoft.env, { reason: refusedDisp.gate.reason });
    // Ledger MUST NOT contain any hard permanent stop escalated from the bare soft stop
    expect(fxSoft.readLedger().stops.some((s) => isHardPermanentStopLock(s))).toBe(false);
    // Subsequent Captain-authorized read_only_review on sf2 MUST succeed!
    const sfAuth = spawnSync("bun", [...bunIsolationArgs(), APPROVALS_BIN, "add", "--ask", "ro soft", "--words", "approve ro sf2", "--by", "Maintainer", "--scope", `read_only_review ${sf2.head}`, "--outcome", "approved"], { cwd: fxSoft.repoDir, env: fxSoft.env, encoding: "utf8", timeout: 30_000 });
    expect(sfAuth.status, String(sfAuth.stderr)).toBe(0);
    const sfRoGate = branchRounds.evaluateDispatchGate(fxSoft.repoDir, fxSoft.env, { base: "main", kind: "plan", nextStep: "full", readOnly: true });
    expect(sfRoGate?.allowed, sfRoGate?.reason).toBe(true);
    expect(sfRoGate?.mode).toBe("read-only-verify");
    // Unreviewed sf2 stays gated on missing clean review evidence (NOT permanently hard-locked with stop_retroactive_unlock_forbidden)
    const sfCapBeforeRo = branchRounds.unresolvedCapStopAt(fxSoft.repoDir, fxSoft.env, { branch: fxSoft.branch, head: sf2.head, tree: sf2.tree, base: "main" });
    expect(sfCapBeforeRo.blocked).toBe(true);
    if (sfCapBeforeRo.blocked) expect(sfCapBeforeRo.reason).not.toContain("stop_retroactive_unlock_forbidden");
    // Once read-only verification records a clean review on sf2, unresolvedCapStopAt unblocks cleanly
    fxSoft.appendReviewRow(mkVerifiedRow({ pass: 3, head: sf2.head, tree: sf2.tree, ts: new Date(Date.now() + 5_000).toISOString(), status: "clean", findings: [] }));
    expect(branchRounds.unresolvedCapStopAt(fxSoft.repoDir, fxSoft.env, { branch: fxSoft.branch, head: sf2.head, tree: sf2.tree, base: "main" }).blocked).toBe(false);
    // Bare PR-body stop (not in ledger yet) never refuses a dispatch, so nothing escalates it
    const fxPrSoft = makeParityRepo("feat/t28-pr-body-soft-no-escalation");
    const ps1 = fxPrSoft.commitFile("ps.ts", "export const ps = 1;\n", "ps1");
    const ps2 = fxPrSoft.commitFile("ps.ts", "export const ps = 2;\n", "ps2");
    const barePrBody = ["## Summary", "", "Bare soft stop.", "", "```gstack-receipt-runs", JSON.stringify({ head: ps1.head, tree: ps1.tree, run: "pr-soft-1", at: t60sAgo, mark: "stop", review_loop: { passes: 2, blocking_found: 1, deferred: 0, rounds: 2 } }), "```"].join("\n");
    const prGate = branchRounds.evaluateDispatchGate(fxPrSoft.repoDir, fxPrSoft.env, { base: "main", kind: "pass", nextStep: "full", prBody: barePrBody });
    expect(prGate?.allowed, prGate?.reason).toBe(true);
    expect(fxPrSoft.readSummary(barePrBody).stops.some((s) => isHardPermanentStopLock(s))).toBe(false);
    const psAuth = spawnSync("bun", [...bunIsolationArgs(), APPROVALS_BIN, "add", "--ask", "ro pr soft", "--words", "approve ro ps2", "--by", "Maintainer", "--scope", `read_only_review ${ps2.head}`, "--outcome", "approved"], { cwd: fxPrSoft.repoDir, env: fxPrSoft.env, encoding: "utf8", timeout: 30_000 });
    expect(psAuth.status, String(psAuth.stderr)).toBe(0);
    const psRoGate = branchRounds.evaluateDispatchGate(fxPrSoft.repoDir, fxPrSoft.env, { base: "main", kind: "plan", nextStep: "full", readOnly: true, prBody: barePrBody });
    expect(psRoGate?.allowed, psRoGate?.reason).toBe(true);
    expect(psRoGate?.mode).toBe("read-only-verify");

    // Negative control: real hard stop (explicit_human_stop) STILL blocks Captain read_only_review even after refused dispatch
    branchRounds.recordBranchStop(fxSoft.repoDir, fxSoft.env, {
      run: "hard-human-1", head: sf2.head, tree: sf2.tree, passes: 2, unresolvedBlockers: [], reason: "Human stop: architecture rejected", explicitHumanStop: true,
    });
    const refusedHard = branchRounds.recordDispatchedRound(fxSoft.repoDir, fxSoft.env, {
      out: path.join(fxSoft.root, "p4-refused"), passId: "p4", ledger: path.join(fxSoft.root, "p4-refused/review-ledger.jsonl"), merged: path.join(fxSoft.root, "p4-refused/merged.jsonl"), base: "main",
    });
    expect(refusedHard.ok).toBe(false);
    const hardRoGate = branchRounds.evaluateDispatchGate(fxSoft.repoDir, fxSoft.env, { base: "main", kind: "plan", nextStep: "full", readOnly: true });
    expect(hardRoGate?.allowed).toBe(false);
    expect(hardRoGate?.reason).toContain("stop_retroactive_unlock_forbidden");

    // (e) cmdStop reversibleOptOut gating: never stamp reversible_opt_out on working_tree_dirty, PR_HISTORY_UNAVAILABLE, or unverified --reason fixed2
    const fxGate = makeParityRepo("feat/t28-cmdstop-reversible-gating");
    const gt1 = fxGate.commitFile("gt.ts", "export const gt = 1;\n", "gt1");
    fxGate.appendReviewRow(mkVerifiedRow({ pass: 1, head: gt1.head, tree: gt1.tree, ts: tNowIso, status: "issues_found", findings: [{ root_cause_id: "gt.ts:1:bug", severity: "high", blocking: true, action: "open", path: "gt.ts", line: 1, summary: "bug", evidence: { reproducer_type: "test_case", reference: "test/gt.ts", revision_sha: gt1.head } }] }));
    const gtBody = path.join(fxGate.root, "gt-pr.md");
    const runCmdStop = (runId: string, extraArgs: string[], extraEnv: Record<string, string> = {}) => {
      fs.writeFileSync(gtBody, "## Summary\n\nT28 cmdStop gating.\n");
      const res = spawnSync(
        "bun",
        [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", gtBody, "--run", runId, "--since", new Date(nowMs - 60_000).toISOString(), ...extraArgs],
        { cwd: fxGate.repoDir, env: { ...fxGate.env, ...extraEnv }, encoding: "utf8", timeout: 30_000 },
      );
      expect(res.status, String(res.stdout) + String(res.stderr)).toBe(0);
      return fxGate.readLedger().stops.at(-1)!;
    };
    const dirtyStop = runCmdStop("t28-dirty", ["--reason", "working_tree_dirty"]);
    expect(dirtyStop.reversible_opt_out).toBeUndefined();
    expect(dirtyStop.transient_refusal).toBe(true);
    const histStop = runCmdStop("t28-hist", ["--reason", "PR_HISTORY_UNAVAILABLE: gh offline"]);
    expect(histStop.reversible_opt_out).toBeUndefined();
    expect(histStop.transient_refusal).toBe(true);
    const dirtyEvenUnderFixed2 = runCmdStop("t28-dirty-f2", ["--reason", "working_tree_dirty"], { GSTACK_REVIEW_CAP_MODE: "fixed2" });
    expect(dirtyEvenUnderFixed2.reversible_opt_out).toBeUndefined();
    expect(dirtyEvenUnderFixed2.transient_refusal).toBe(true);
    const unverifiedFixed2Res = spawnSync(
      "bun",
      [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", gtBody, "--run", "t28-unverified-f2", "--since", new Date(nowMs - 60_000).toISOString(), "--reason", "fixed2"],
      { cwd: fxGate.repoDir, env: fxGate.env, encoding: "utf8", timeout: 30_000 },
    );
    expect(unverifiedFixed2Res.status, String(unverifiedFixed2Res.stdout) + String(unverifiedFixed2Res.stderr)).toBe(3);
    expect(unverifiedFixed2Res.stderr).toContain("review rounds have no cap and no older cap refusal exists at this revision");
    // None of those transient stops may reconcile an unrelated reasonless legacy mark:stop
    const reasonlessAtGt1 = { mark: "stop" as const, head: gt1.head, tree: gt1.tree, run: "legacy-1", review_loop: { passes: 2, blocking_found: 1, rounds: 2 } };
    expect(isLegacyReasonlessCapStopReconciled(reasonlessAtGt1, [dirtyStop, histStop, dirtyEvenUnderFixed2])).toBe(false);
    // The retired fixed2 switch verifies nothing either; only an older cap refusal at this revision DOES stamp reversible_opt_out: true
    const stopsBeforeRetired = fxGate.readLedger().stops.length;
    const retiredFixed2Res = spawnSync(
      "bun",
      [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", gtBody, "--run", "t28-retired-f2", "--since", new Date(nowMs - 60_000).toISOString(), "--reason", "fixed2"],
      { cwd: fxGate.repoDir, env: { ...fxGate.env, GSTACK_REVIEW_CAP_MODE: "fixed2" }, encoding: "utf8", timeout: 30_000 },
    );
    expect(retiredFixed2Res.status, String(retiredFixed2Res.stdout) + String(retiredFixed2Res.stderr)).toBe(3);
    expect(fxGate.readLedger().stops.length).toBe(stopsBeforeRetired);
    branchRounds.recordCapRefusal(fxGate.repoDir, fxGate.env, { reason: "PR_ROUND_CAP: review_cap_mode=fixed2" });
    const verifiedFixed2Stop = runCmdStop("t28-verified-f2", ["--reason", "fixed2"]);
    expect(verifiedFixed2Stop.reversible_opt_out).toBe(true);

    // (f) sanitizeStopReason Windows single-backslash + forward-slash + /root/ redaction aligned with HOME_PATH / publicReceiptLeaks
    const winSingle = "failed at C:\\Users\\alice\\dev\\gstack\\pass-manifest.json and D:/Users/bob/tmp/a.json";
    const rootUnix = "failed at /root/.gstack/projects/demo/pass-manifest.json and /root/ and /home/dev/x and /Users/dev/y";
    const relPath = "clean relative src/home/index.ts and docs/root/guide.md";
    const sanWin = sanitizeStopReason(winSingle);
    const sanRoot = sanitizeStopReason(rootUnix);
    expect(sanWin).not.toContain("Users");
    expect(sanWin).toContain("<redacted-path>");
    expect(publicReceiptLeaks({ stop: { reason: sanWin } })).toEqual([]);
    expect(sanRoot).not.toContain("/root/");
    expect(sanRoot).not.toContain("/home/");
    expect(sanRoot).not.toContain("/Users/");
    expect(publicReceiptLeaks({ stop: { reason: sanRoot } })).toEqual([]);
    expect(sanitizeStopReason(relPath)).toBe(relPath);

    // Public-repo cmdStop inheriting Windows + /root/ paths in cap-refusal succeeds without leaking host paths
    const fxWinPub = makeParityRepo("feat/t28-win-root-public-scrub");
    const wp1 = fxWinPub.commitFile("wp.ts", "export const wp = 1;\n", "wp1");
    fxWinPub.appendReviewRow(mkVerifiedRow({ pass: 1, head: wp1.head, tree: wp1.tree, ts: tNowIso, status: "issues_found", findings: [{ root_cause_id: "wp.ts:1:bug", severity: "high", blocking: true, action: "open", path: "wp.ts", line: 1, summary: "bug", evidence: { reproducer_type: "test_case", reference: "test/wp.ts", revision_sha: wp1.head } }] }));
    branchRounds.recordCapRefusal(fxWinPub.repoDir, fxWinPub.env, {
      reason: "PR_HISTORY_UNAVAILABLE: error at C:\\Users\\runner\\.gstack\\state.json and /root/.gstack/log.jsonl",
    });
    const wpBody = path.join(fxWinPub.root, "wp-pr.md");
    fs.writeFileSync(wpBody, "## Summary\n\nPublic Windows and root path scrub.\n");
    const wpStop = spawnSync(
      "bun",
      [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", wpBody, "--run", "wp-pub-1", "--since", new Date(nowMs - 60_000).toISOString()],
      { cwd: fxWinPub.repoDir, env: { ...fxWinPub.env, GSTACK_REPO_VISIBILITY: "public" }, encoding: "utf8", timeout: 30_000 },
    );
    expect(wpStop.status, String(wpStop.stdout) + String(wpStop.stderr)).toBe(0);
    const wpText = fs.readFileSync(wpBody, "utf8");
    expect(wpText).not.toContain("C:\\Users\\");
    expect(wpText).not.toContain("/root/");
    expect(wpText).toContain("<redacted-path>");

    // (g) resolveRoundLastActivityMs: post-boundary clamping (<= nowMs), symlink rejection, out-of-range/future rejection, last_activity_at, sweeps, custom manifest.ledger & containment
    const actDir = path.join(fxWinPub.root, "act-unit");
    const extDir = path.join(fxWinPub.root, "act-outside");
    fs.mkdirSync(actDir, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    const aStart = nowMs - 25 * 3600_000;
    const aSent = aStart + 10_000;
    const aNextStart = aStart + 25 * 3600_000 - 10_000;
    const aPostBoundary = aNextStart + 5_000;
    const aFuture = nowMs + 120_000;
    const ovDir = path.join(actDir, "overlap");
    fs.mkdirSync(ovDir, { recursive: true });
    fs.writeFileSync(path.join(ovDir, "review-ledger.jsonl"), [
      JSON.stringify({ event: "sent", at: new Date(aSent).toISOString() }),
      JSON.stringify({ event: "output", at: new Date(aPostBoundary).toISOString() }),
      JSON.stringify({ event: "future_bogus", at: new Date(aFuture).toISOString() }),
      JSON.stringify({ event: "before_start", at: new Date(aStart - 60_000).toISOString() }),
    ].join("\n") + "\n");
    expect(resolveRoundLastActivityMs({ out: ovDir }, aStart, aNextStart, nowMs)).toBe(aNextStart);
    const ovActive = computeActiveReviewSeconds([
      { head: "a".repeat(40), tree: "1".repeat(40), started_at: new Date(aStart).toISOString(), status: "in_progress", out: ovDir },
      { head: "b".repeat(40), tree: "2".repeat(40), started_at: new Date(aNextStart).toISOString(), completed_at: new Date(nowMs).toISOString(), status: "issues_found" },
    ], nowMs);
    expect(ovActive).toBeGreaterThanOrEqual(25 * 3600 - 5);
    const symDir = path.join(actDir, "symlinked");
    fs.mkdirSync(symDir, { recursive: true });
    const realTarget = path.join(extDir, "real-ledger.jsonl");
    fs.writeFileSync(realTarget, JSON.stringify({ event: "done", at: new Date(aSent).toISOString() }) + "\n");
    fs.symlinkSync(realTarget, path.join(symDir, "review-ledger.jsonl"));
    const realMf = path.join(extDir, "real-manifest.json");
    fs.writeFileSync(realMf, JSON.stringify({ readers: [{ state_at: new Date(aSent).toISOString() }] }));
    fs.symlinkSync(realMf, path.join(symDir, "pass-manifest.json"));
    expect(resolveRoundLastActivityMs({ out: symDir }, aStart, aNextStart, nowMs)).toBeNull();
    expect(resolveRoundLastActivityMs({ out: symDir, last_activity_at: new Date(aSent + 5_000).toISOString() }, aStart, aNextStart, nowMs)).toBe(aSent + 5_000);
    const swDir = path.join(actDir, "sweeps-custom");
    fs.mkdirSync(swDir, { recursive: true });
    const customLedger = path.join(swDir, "custom-events.jsonl");
    fs.writeFileSync(customLedger, JSON.stringify({ event: "judge", at: new Date(aSent + 45_000).toISOString() }) + "\n");
    fs.writeFileSync(path.join(swDir, "pass-manifest.json"), JSON.stringify({
      ledger: customLedger,
      sweeps: { specialists: { start: { at: new Date(aSent + 20_000).toISOString() }, history: [{ at: new Date(aSent + 30_000).toISOString() }] } },
    }));
    expect(resolveRoundLastActivityMs({ out: swDir }, aStart, aNextStart, nowMs)).toBe(aSent + 45_000);
    const escDir = path.join(actDir, "escaped-ledger");
    fs.mkdirSync(escDir, { recursive: true });
    fs.writeFileSync(path.join(escDir, "pass-manifest.json"), JSON.stringify({ ledger: realTarget }));
    expect(resolveRoundLastActivityMs({ out: escDir }, aStart, aNextStart, nowMs)).toBeNull();

    // (h) cmdStop after soft_stop_refusal cap-refusal MUST NOT escalate bare soft stop into hard lock
    const fxSoftStop = makeParityRepo("feat/t28-cmdstop-after-soft-refusal");
    const ss1 = fxSoftStop.commitFile("ss.ts", "export const ss = 1;\n", "ss1");
    const ss2 = fxSoftStop.commitFile("ss.ts", "export const ss = 2;\n", "ss2");
    fxSoftStop.writeRoundsLedger([
      { id: "r1", round_kind: "full", source: "dispatch", head: ss1.head, tree: ss1.tree, wtree: ss1.tree, started_at: new Date(nowMs - 120_000).toISOString(), completed_at: new Date(nowMs - 90_000).toISOString(), status: "issues_found", blocking_open: ["ss.ts:1:bug"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: ss1.head, tree: ss1.tree, wtree: ss1.tree, started_at: new Date(nowMs - 80_000).toISOString(), completed_at: new Date(nowMs - 60_000).toISOString(), status: "issues_found", blocking_open: ["ss.ts:1:bug"], evidence_paths: [] },
    ], [{ at: new Date(nowMs - 55_000).toISOString(), head: ss1.head, tree: ss1.tree, rounds: 2, cap: 2, reason: "", unresolved_blockers: ["ss.ts:1:bug"], evidence_paths: [], source: "stop" }]);
    fxSoftStop.appendReviewRow(mkVerifiedRow({ pass: 2, head: ss2.head, tree: ss2.tree, ts: tNowIso, status: "issues_found", findings: [{ root_cause_id: "ss.ts:1:bug", severity: "high", blocking: true, action: "open", path: "ss.ts", line: 1, summary: "bug", evidence: { reproducer_type: "test_case", reference: "test/ss.ts", revision_sha: ss2.head } }] }));
    const ssRef = branchRounds.recordDispatchedRound(fxSoftStop.repoDir, fxSoftStop.env, {
      out: path.join(fxSoftStop.root, "p3-ref"), passId: "p3", ledger: path.join(fxSoftStop.root, "p3-ref/review-ledger.jsonl"), merged: path.join(fxSoftStop.root, "p3-ref/merged.jsonl"), base: "main",
    });
    expect(ssRef.ok).toBe(false);
    expect(ssRef.gate.softStopOnly).toBe(true);
    const ssBody = path.join(fxSoftStop.root, "ss-pr.md");
    fs.writeFileSync(ssBody, "## Summary\n\nSoft stop cmdStop test.\n");
    const ssCmd = spawnSync("bun", [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", ssBody, "--run", "ss-stop-1", "--since", new Date(nowMs - 60_000).toISOString()], { cwd: fxSoftStop.repoDir, env: fxSoftStop.env, encoding: "utf8", timeout: 30_000 });
    expect(ssCmd.status, String(ssCmd.stdout) + String(ssCmd.stderr)).toBe(0);
    expect(fxSoftStop.readLedger().stops.some((s) => isHardPermanentStopLock(s))).toBe(false);
    const ss3 = fxSoftStop.commitFile("ss.ts", "export const ss = 3;\n", "ss3");
    const ssAuth = spawnSync("bun", [...bunIsolationArgs(), APPROVALS_BIN, "add", "--ask", "ro ss3", "--words", "approve ro ss3", "--by", "Maintainer", "--scope", `read_only_review ${ss3.head}`, "--outcome", "approved"], { cwd: fxSoftStop.repoDir, env: fxSoftStop.env, encoding: "utf8", timeout: 30_000 });
    expect(ssAuth.status, String(ssAuth.stderr)).toBe(0);
    const ssRoGate = branchRounds.evaluateDispatchGate(fxSoftStop.repoDir, fxSoftStop.env, { base: "main", kind: "plan", nextStep: "full", readOnly: true, prBody: fs.readFileSync(ssBody, "utf8") });
    expect(ssRoGate?.allowed, ssRoGate?.reason).toBe(true);
    expect(ssRoGate?.mode).toBe("read-only-verify");

    // (i) Descendant fix commit soft_stop_refusal with inherited blockers -> Captain read_only_review Step 9 clean -> Step 11 voices (stage=voices & pass --voices) allowed
    const fxVoiceRo = makeParityRepo("feat/t28-soft-refusal-step11-voices");
    const vr1 = fxVoiceRo.commitFile("vr.ts", "export const vr = 1;\n", "vr1");
    const vr2 = fxVoiceRo.commitFile("vr.ts", "export const vr = 2;\n", "vr2");
    fxVoiceRo.writeRoundsLedger([
      { id: "r1", round_kind: "full", source: "dispatch", head: vr1.head, tree: vr1.tree, wtree: vr1.tree, started_at: new Date(nowMs - 120_000).toISOString(), completed_at: new Date(nowMs - 90_000).toISOString(), status: "issues_found", blocking_open: ["vr.ts:1:bug"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: vr1.head, tree: vr1.tree, wtree: vr1.tree, started_at: new Date(nowMs - 80_000).toISOString(), completed_at: new Date(nowMs - 60_000).toISOString(), status: "issues_found", blocking_open: ["vr.ts:1:bug"], evidence_paths: [] },
    ], [{ at: new Date(nowMs - 55_000).toISOString(), head: vr1.head, tree: vr1.tree, rounds: 2, cap: 2, reason: "", unresolved_blockers: ["vr.ts:1:bug"], evidence_paths: [], source: "stop" }]);
    const vrRef = branchRounds.recordDispatchedRound(fxVoiceRo.repoDir, fxVoiceRo.env, {
      out: path.join(fxVoiceRo.root, "p3-ref"), passId: "p3", ledger: path.join(fxVoiceRo.root, "p3-ref/review-ledger.jsonl"), merged: path.join(fxVoiceRo.root, "p3-ref/merged.jsonl"), base: "main",
    });
    expect(vrRef.ok).toBe(false);
    expect(vrRef.gate.softStopOnly).toBe(true);
    const vrAuth = spawnSync("bun", [...bunIsolationArgs(), APPROVALS_BIN, "add", "--ask", "ro vr2", "--words", "approve ro vr2", "--by", "Maintainer", "--scope", `read_only_review ${vr2.head}`, "--outcome", "approved"], { cwd: fxVoiceRo.repoDir, env: fxVoiceRo.env, encoding: "utf8", timeout: 30_000 });
    expect(vrAuth.status, String(vrAuth.stderr)).toBe(0);
    const vrOut = path.join(fxVoiceRo.root, "p3-ro");
    fs.mkdirSync(vrOut, { recursive: true });
    const vrDisp = branchRounds.recordDispatchedRound(fxVoiceRo.repoDir, fxVoiceRo.env, {
      out: vrOut, passId: "p3", ledger: path.join(vrOut, "review-ledger.jsonl"), merged: path.join(vrOut, "merged.jsonl"), base: "main", readOnly: true, nextStep: "full",
    });
    expect(vrDisp.ok, vrDisp.gate.reason).toBe(true);
    fs.writeFileSync(path.join(vrOut, "pass-manifest.json"), JSON.stringify({
      version: 1, pass: "p3", out: vrOut, ledger: path.join(vrOut, "review-ledger.jsonl"), merged: path.join(vrOut, "merged.jsonl"),
      base: "main", read_only: true,
      readers: [
        { reader: "specialist-batched", stage: "specialists", state: "collected", role: "specialist-batched" },
        { reader: "adversarial-native", stage: "voices", state: "planned", role: "adversarial-native" },
      ],
    }));
    fxVoiceRo.appendReviewRow(mkVerifiedRow({ pass: 3, head: vr2.head, tree: vr2.tree, ts: new Date(Date.now() + 2_000).toISOString(), status: "clean", findings: [] }));
    const vrStageVoices = branchRounds.evaluateDispatchGate(fxVoiceRo.repoDir, fxVoiceRo.env, {
      base: "main", kind: "stage", stage: "voices", manifestPath: path.join(vrOut, "pass-manifest.json"),
    });
    expect(vrStageVoices?.allowed, vrStageVoices?.reason).toBe(true);
    const vrPassVoices = branchRounds.evaluateDispatchGate(fxVoiceRo.repoDir, fxVoiceRo.env, {
      base: "main", kind: "pass", voicesOnly: true, nextStep: "voices",
    });
    expect(vrPassVoices?.allowed, vrPassVoices?.reason).toBe(true);

    // (j) an unknown cap mode is ignored, and evidence & postReview refusals MUST NOT be misclassified as reversible 2-round opt-outs
    const fxInv = makeParityRepo("feat/t28-invalid-config-not-reversible");
    const iv1 = fxInv.commitFile("iv.ts", "export const iv = 1;\n", "iv1");
    const iv2 = fxInv.commitFile("iv.ts", "export const iv = 2;\n", "iv2");
    fxInv.writeRoundsLedger([
      { id: "r1", round_kind: "full", source: "dispatch", head: iv1.head, tree: iv1.tree, wtree: iv1.tree, started_at: new Date(nowMs - 120_000).toISOString(), completed_at: new Date(nowMs - 90_000).toISOString(), status: "issues_found", blocking_open: ["iv.ts:1:bug"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: iv2.head, tree: iv2.tree, wtree: iv2.tree, started_at: new Date(nowMs - 80_000).toISOString(), completed_at: new Date(nowMs - 60_000).toISOString(), status: "issues_found", blocking_open: ["iv.ts:1:bug"], evidence_paths: [] },
    ], []);
    fxInv.appendReviewRow(mkVerifiedRow({ pass: 2, head: iv2.head, tree: iv2.tree, ts: tNowIso, status: "issues_found", findings: [{ root_cause_id: "iv.ts:1:bug", severity: "high", blocking: true, action: "open", path: "iv.ts", line: 1, summary: "bug", evidence: { reproducer_type: "test_case", reference: "test/iv.ts", revision_sha: iv2.head } }] }));
    const bogusEnv = { ...fxInv.env, GSTACK_REVIEW_CAP_MODE: "bogus_invalid_mode" };
    const invDisp = branchRounds.recordDispatchedRound(fxInv.repoDir, bogusEnv, {
      out: path.join(fxInv.root, "p3-inv"), passId: "p3", ledger: path.join(fxInv.root, "p3-inv/review-ledger.jsonl"), merged: path.join(fxInv.root, "p3-inv/merged.jsonl"), base: "main",
    });
    expect(invDisp.ok).toBe(false);
    expect(invDisp.gate.reversibleOptOut).toBeFalsy();
    const invCapStop = fxInv.readLedger().stops.at(-1)!;
    expect(invCapStop.reversible_opt_out).toBeUndefined();
    expect(invCapStop.transient_refusal).toBeUndefined();
    expect(invCapStop.reason).toContain("convergence fail-closed: open blockers on reviewed HEAD must be fixed in a new commit");
    const invBody = path.join(fxInv.root, "iv-pr.md");
    fs.writeFileSync(invBody, "## Summary\n\nInvalid config stop.\n");
    const invCmd = spawnSync("bun", [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", invBody, "--run", "iv-stop-1", "--since", new Date(nowMs - 60_000).toISOString()], { cwd: fxInv.repoDir, env: bogusEnv, encoding: "utf8", timeout: 30_000 });
    expect(invCmd.status, String(invCmd.stdout) + String(invCmd.stderr)).toBe(0);
    expect(fxInv.readLedger().stops.at(-1)?.reversible_opt_out).toBeUndefined();
    const bareAtIv2 = { mark: "stop" as const, head: iv2.head, tree: iv2.tree, run: "leg-iv", review_loop: { passes: 2, blocking_found: 1, rounds: 2 } };
    expect(isLegacyReasonlessCapStopReconciled(bareAtIv2, fxInv.readLedger().stops)).toBe(false);
    const postRevGate = branchRounds.evaluateDispatchGate(fxInv.repoDir, fxInv.env, { base: "main", kind: "pass", nextStep: "scoped", postReview: true });
    expect(postRevGate?.allowed).toBe(false);
    expect(postRevGate?.reason).toContain("convergence fail-closed: open blockers on reviewed HEAD must be fixed in a new commit");

    // (k) retry-incomplete convergence admission enforces 24h ceiling against failedSameRev active time (blocks >=24h, admits crashed 5m)
    const fxRet = makeParityRepo("feat/t28-retry-incomplete-elapsed-ceiling");
    const rc1 = fxRet.commitFile("rc.ts", "export const rc = 1;\n", "rc1");
    const rc2 = fxRet.commitFile("rc.ts", "export const rc = 2;\n", "rc2");
    const rc3 = fxRet.commitFile("rc.ts", "export const rc = 3;\n", "rc3");
    const r3StartIso = new Date(nowMs - 24.5 * 3600_000).toISOString();
    const r3FailDir = path.join(fxRet.root, "p3-long-fail");
    fs.mkdirSync(r3FailDir, { recursive: true });
    fs.writeFileSync(path.join(r3FailDir, "pass-manifest.json"), JSON.stringify({
      version: 1, pass: "p3", out: r3FailDir, ledger: path.join(r3FailDir, "review-ledger.jsonl"),
      readers: [{ reader: "specialist-batched", stage: "specialists", state: "failed", state_at: new Date(nowMs - 10_000).toISOString() }],
    }));
    fs.writeFileSync(path.join(r3FailDir, "review-ledger.jsonl"), JSON.stringify({ event: "failed", at: new Date(nowMs - 10_000).toISOString() }) + "\n");
    fxRet.writeRoundsLedger([
      { id: "r1", round_kind: "full", source: "dispatch", head: rc1.head, tree: rc1.tree, wtree: rc1.tree, started_at: new Date(nowMs - 25 * 3600_000).toISOString(), completed_at: new Date(nowMs - 25 * 3600_000 + 360_000).toISOString(), status: "issues_found", blocking_open: ["rt-1", "rt-2"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: rc2.head, tree: rc2.tree, wtree: rc2.tree, started_at: new Date(nowMs - 24.8 * 3600_000).toISOString(), completed_at: new Date(nowMs - 24.8 * 3600_000 + 360_000).toISOString(), status: "issues_found", blocking_open: ["rt-2"], evidence_paths: [] },
      { id: "r3", round_kind: "full", source: "dispatch", pass_id: "p3", out: r3FailDir, ledger: path.join(r3FailDir, "review-ledger.jsonl"), head: rc3.head, tree: rc3.tree, wtree: rc3.tree, started_at: r3StartIso, status: "in_progress", convergence_mode: true, convergence_round: 3, blocking_open: [], evidence_paths: [] },
    ], []);
    const retDefault = branchRounds.evaluateDispatchGate(fxRet.repoDir, fxRet.env, { base: "main", kind: "pass", nextStep: "full" });
    expect(retDefault?.allowed).toBe(true);
    const retBlocked = branchRounds.evaluateDispatchGate(fxRet.repoDir, { ...fxRet.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "24" }, { base: "main", kind: "pass", nextStep: "full" });
    expect(retBlocked?.allowed).toBe(false);
    expect(retBlocked?.reason).toContain("reached ceiling (24h)");
    const r3ShortDir = path.join(fxRet.root, "p3-short-fail");
    fs.mkdirSync(r3ShortDir, { recursive: true });
    const r3ShortAt = new Date(nowMs - 24.5 * 3600_000 + 300_000).toISOString();
    fs.writeFileSync(path.join(r3ShortDir, "pass-manifest.json"), JSON.stringify({
      version: 1, pass: "p3", out: r3ShortDir, ledger: path.join(r3ShortDir, "review-ledger.jsonl"),
      readers: [{ reader: "specialist-batched", stage: "specialists", state: "failed", state_at: r3ShortAt }],
    }));
    fs.writeFileSync(path.join(r3ShortDir, "review-ledger.jsonl"), JSON.stringify({ event: "failed", at: r3ShortAt }) + "\n");
    fxRet.writeRoundsLedger([
      { id: "r1", round_kind: "full", source: "dispatch", head: rc1.head, tree: rc1.tree, wtree: rc1.tree, started_at: new Date(nowMs - 25 * 3600_000).toISOString(), completed_at: new Date(nowMs - 25 * 3600_000 + 360_000).toISOString(), status: "issues_found", blocking_open: ["rt-1", "rt-2"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: rc2.head, tree: rc2.tree, wtree: rc2.tree, started_at: new Date(nowMs - 24.8 * 3600_000).toISOString(), completed_at: new Date(nowMs - 24.8 * 3600_000 + 360_000).toISOString(), status: "issues_found", blocking_open: ["rt-2"], evidence_paths: [] },
      { id: "r3", round_kind: "full", source: "dispatch", pass_id: "p3", out: r3ShortDir, ledger: path.join(r3ShortDir, "review-ledger.jsonl"), head: rc3.head, tree: rc3.tree, wtree: rc3.tree, started_at: r3StartIso, status: "in_progress", convergence_mode: true, convergence_round: 3, blocking_open: [], evidence_paths: [] },
    ], []);
    const retAllowed = branchRounds.evaluateDispatchGate(fxRet.repoDir, fxRet.env, { base: "main", kind: "pass", nextStep: "full" });
    expect(retAllowed?.allowed, retAllowed?.reason).toBe(true);
    expect(retAllowed?.mode).toBe("retry-incomplete");

    // (l) checkManifestGate resume/stage on failed convergence manifest (removed into retryable) enforces 24h & explicit wall-clock caps even with empty local summary.records
    const fxMf = makeParityRepo("feat/t28-manifest-gate-retryable-elapsed");
    const mf1 = fxMf.commitFile("mf.ts", "export const mf = 1;\n", "mf1");
    const mfDir = path.join(fxMf.root, "p3-mf-fail");
    fs.mkdirSync(mfDir, { recursive: true });
    const mfPath = path.join(mfDir, "pass-manifest.json");
    fs.writeFileSync(mfPath, JSON.stringify({
      version: 1, pass: "p3", out: mfDir, ledger: path.join(mfDir, "review-ledger.jsonl"),
      convergence_mode: true, convergence_round: 3, bound_head: mf1.head, bound_tree: mf1.tree,
      readers: [{ reader: "specialist-batched", stage: "specialists", state: "failed", state_at: new Date(nowMs - 10_000).toISOString() }],
    }));
    fs.mkdirSync(path.dirname(fxMf.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxMf.ledgerPath(), JSON.stringify({
      v: 1, branch: fxMf.branch, slug: fxMf.slug, updated_at: tNowIso,
      external_prior_rounds: 2, external_prior_full: 2,
      rounds: [
        { id: "r3-mf", round_kind: "full", source: "dispatch", pass_id: "p3", out: mfDir, ledger: path.join(mfDir, "review-ledger.jsonl"), head: mf1.head, tree: mf1.tree, wtree: mf1.tree, started_at: new Date(nowMs - 25 * 3600_000).toISOString(), status: "in_progress", convergence_mode: true, convergence_round: 3, blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2));
    const mfResDefault = branchRounds.evaluateDispatchGate(fxMf.repoDir, fxMf.env, { base: "main", kind: "pass", manifestPath: mfPath, out: mfDir, passId: "p3" });
    expect(mfResDefault?.allowed).toBe(true);
    const mfRes24 = branchRounds.evaluateDispatchGate(fxMf.repoDir, { ...fxMf.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "24" }, { base: "main", kind: "pass", manifestPath: mfPath, out: mfDir, passId: "p3" });
    expect(mfRes24?.allowed).toBe(false);
    expect(mfRes24?.reason).toContain("reached ceiling (24h)");
    const mfResCap2 = branchRounds.evaluateDispatchGate(fxMf.repoDir, { ...fxMf.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "2" }, { base: "main", kind: "stage", stage: "specialists", manifestPath: mfPath, out: mfDir });
    expect(mfResCap2?.allowed).toBe(false);
    expect(mfResCap2?.reason).toContain("reached ceiling (2h)");

    // (m) kind='plan' + blockingOpen=true preserves a permanent fail-closed conv.reason, and render/voicesOnly fall-throughs refused on invalid persisted state never emit REVERSIBLE_TWO_ROUND_CAP_RE
    const invStateFile = convergenceStatePath(fxInv.env, fxInv.slug, fxInv.branch);
    fs.mkdirSync(path.dirname(invStateFile), { recursive: true });
    fs.writeFileSync(invStateFile, JSON.stringify({ pilot_config: { rollback_state: { active: "yes" } } }) + "\n");
    const planBlockInv = branchRounds.evaluateDispatchGate(fxInv.repoDir, bogusEnv, { base: "main", kind: "plan", nextStep: "full", blockingOpen: true });
    expect(planBlockInv?.allowed).toBe(false);
    expect(planBlockInv?.reversibleOptOut).toBeFalsy();
    expect(planBlockInv?.reason).toContain("invalid_persisted_rollback_state");
    expect(isReversibleTwoRoundCapReason(planBlockInv?.reason)).toBe(false);
    const renderFallthrough = branchRounds.evaluateDispatchGate(fxInv.repoDir, fxInv.env, { base: "main", kind: "render", role: "red-team" });
    expect(renderFallthrough?.allowed).toBe(false);
    expect(renderFallthrough?.reason).toContain("invalid_persisted_rollback_state");
    expect(renderFallthrough?.reversibleOptOut).toBeFalsy();
    expect(isReversibleTwoRoundCapReason(renderFallthrough?.reason)).toBe(false);
    const voicesFallthrough = branchRounds.evaluateDispatchGate(fxInv.repoDir, fxInv.env, { base: "main", kind: "pass", voicesOnly: true, nextStep: "voices" });
    expect(voicesFallthrough?.allowed).toBe(false);
    expect(voicesFallthrough?.reason).toContain("invalid_persisted_rollback_state");
    expect(voicesFallthrough?.reversibleOptOut).toBeFalsy();
    expect(isReversibleTwoRoundCapReason(voicesFallthrough?.reason)).toBe(false);

    // (n) Unverified --reason fixed2 / rollback_active passed to cmdStop in convergence mode fails closed (exit 3) without writing non-locking stop
    const fxSpoof = makeParityRepo("feat/t28-cmdstop-unverified-fixed2");
    const sp1 = fxSpoof.commitFile("sp.ts", "export const sp = 1;\n", "sp1");
    fxSpoof.writeRoundsLedger([
      { id: "r1", round_kind: "full", source: "dispatch", head: sp1.head, tree: sp1.tree, wtree: sp1.tree, started_at: new Date(nowMs - 120_000).toISOString(), completed_at: new Date(nowMs - 60_000).toISOString(), status: "issues_found", blocking_open: ["sp.ts:1:bug"], evidence_paths: [] },
    ], []);
    fxSpoof.appendReviewRow(mkVerifiedRow({ pass: 1, head: sp1.head, tree: sp1.tree, ts: tNowIso, status: "issues_found", findings: [{ root_cause_id: "sp.ts:1:bug", severity: "high", blocking: true, action: "open", path: "sp.ts", line: 1, summary: "bug", evidence: { reproducer_type: "test_case", reference: "test/sp.ts", revision_sha: sp1.head } }] }));
    const spBody = path.join(fxSpoof.root, "sp-pr.md");
    fs.writeFileSync(spBody, "## Summary\n\nSpoofed fixed2 stop test.\n");
    const spCmd = spawnSync("bun", [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", spBody, "--run", "sp-1", "--since", new Date(nowMs - 60_000).toISOString(), "--reason", "fixed2"], { cwd: fxSpoof.repoDir, env: fxSpoof.env, encoding: "utf8", timeout: 30_000 });
    expect(spCmd.status, String(spCmd.stdout) + String(spCmd.stderr)).toBe(3);
    expect(spCmd.stderr).toContain("review rounds have no cap and no older cap refusal exists at this revision");
    expect(fxSpoof.readLedger().stops.length).toBe(0);
    expect(fs.readFileSync(spBody, "utf8")).not.toContain("gstack-receipt-runs");

    // (o) Pre-PR cmdStop after external PR soft-stop hydration + soft_stop_refusal preserves external lock and never stamps transient_refusal or reversible_opt_out
    const fxExt = makeParityRepo("feat/t28-pre-pr-cmdstop-external-soft-lock");
    const ex1 = fxExt.commitFile("ex.ts", "export const ex = 1;\n", "ex1");
    fs.mkdirSync(path.dirname(fxExt.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxExt.ledgerPath(), JSON.stringify({
      v: 1, branch: fxExt.branch, slug: fxExt.slug, updated_at: tNowIso,
      external_prior_rounds: 2, external_prior_full: 2,
      external_prior_stop_locked: true, external_prior_hard_stop_locked: false,
      rounds: [],
      stops: [{ at: new Date(nowMs - 30_000).toISOString(), head: ex1.head, tree: ex1.tree, rounds: 2, cap: 2, reason: "PR_ROUND_CAP: prior PR stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)", unresolved_blockers: [], evidence_paths: [], source: "cap-refusal", soft_stop_refusal: true }],
    }, null, 2));
    fxExt.appendReviewRow(mkVerifiedRow({ pass: 1, head: ex1.head, tree: ex1.tree, ts: tNowIso, status: "issues_found", findings: [{ root_cause_id: "ex.ts:1:bug", severity: "high", blocking: true, action: "open", path: "ex.ts", line: 1, summary: "bug", evidence: { reproducer_type: "test_case", reference: "test/ex.ts", revision_sha: ex1.head } }] }));
    const exRunFile = path.join(fxExt.repoDir, ".git", "gstack-ship-run");
    fs.writeFileSync(exRunFile, JSON.stringify({ v: 1, run: "ex-prepr-1", state: "open", head: ex1.head, started_at: tNowIso, beat_at: tNowIso }) + "\n");
    const exCmd = spawnSync("bun", [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--run", "ex-prepr-1", "--since", new Date(nowMs - 60_000).toISOString(), "--reason", "working_tree_dirty"], { cwd: fxExt.repoDir, env: { ...fxExt.env, GSTACK_REVIEW_CAP_MODE: "fixed2" }, encoding: "utf8", timeout: 30_000 });
    expect(exCmd.status, String(exCmd.stdout) + String(exCmd.stderr)).toBe(0);
    const exLastStop = fxExt.readLedger().stops.at(-1)!;
    expect(exLastStop.transient_refusal).toBeUndefined();
    expect(exLastStop.reversible_opt_out).toBeUndefined();
    expect(exLastStop.reason).toBe("PR_ROUND_CAP");
    expect(isHardPermanentStopLock(exLastStop)).toBe(false);

    // (p) blockingOpen cap-refusal & stage null-manifest fallthrough never forge reversible_opt_out or pass cmdStop --reason fixed2
    const fxBo = makeParityRepo("feat/t28-blocking-open-non-fixed2-cap-refusal");
    const bo1 = fxBo.commitFile("bo.ts", "export const bo = 1;\n", "bo1");
    const bo2 = fxBo.commitFile("bo.ts", "export const bo = 2;\n", "bo2");
    fxBo.writeRoundsLedger([
      { id: "r1", round_kind: "full", source: "dispatch", head: bo1.head, tree: bo1.tree, wtree: bo1.tree, started_at: new Date(nowMs - 120_000).toISOString(), completed_at: new Date(nowMs - 90_000).toISOString(), status: "issues_found", blocking_open: ["bo.ts:1:bug"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: bo2.head, tree: bo2.tree, wtree: bo2.tree, started_at: new Date(nowMs - 80_000).toISOString(), completed_at: new Date(nowMs - 60_000).toISOString(), status: "issues_found", blocking_open: ["bo.ts:1:bug"], evidence_paths: [] },
    ], []);
    const boPlan = branchRounds.evaluateDispatchGate(fxBo.repoDir, fxBo.env, { base: "main", kind: "plan", nextStep: "full", blockingOpen: true });
    expect(boPlan?.allowed).toBe(false);
    expect(boPlan?.reversibleOptOut).toBeFalsy();
    expect(boPlan?.transientRefusal).toBe(true);
    branchRounds.recordCapRefusal(fxBo.repoDir, fxBo.env, { run: "bo-1", reason: boPlan?.reason, reversibleOptOut: boPlan?.reversibleOptOut === true, transientRefusal: boPlan?.transientRefusal === true });
    const boCapStop = fxBo.readLedger().stops.at(-1)!;
    expect(boCapStop.reversible_opt_out).toBeUndefined();
    expect(boCapStop.transient_refusal).toBe(true);
    expect(isLegacyReasonlessCapStopReconciled({ mark: "stop", head: bo2.head, tree: bo2.tree, run: "leg-bo", review_loop: { passes: 2, blocking_found: 1, rounds: 2 } }, [boCapStop])).toBe(false);
    fxBo.appendReviewRow(mkVerifiedRow({ pass: 1, head: bo1.head, tree: bo1.tree, ts: new Date(nowMs - 90_000).toISOString(), status: "issues_found", findings: [
      { root_cause_id: "bo.ts:1:bug", severity: "high", blocking: true, action: "open", path: "bo.ts", line: 1, summary: "bug1", evidence: { reproducer_type: "test_case", reference: "test/bo.ts", revision_sha: bo1.head } },
      { root_cause_id: "bo.ts:2:bug", severity: "high", blocking: true, action: "open", path: "bo.ts", line: 2, summary: "bug2", evidence: { reproducer_type: "test_case", reference: "test/bo.ts", revision_sha: bo1.head } },
    ] }));
    fxBo.appendReviewRow(mkVerifiedRow({ pass: 2, head: bo2.head, tree: bo2.tree, ts: tNowIso, status: "issues_found", findings: [{ root_cause_id: "bo.ts:1:bug", severity: "high", blocking: true, action: "open", path: "bo.ts", line: 1, summary: "bug1", evidence: { reproducer_type: "test_case", reference: "test/bo.ts", revision_sha: bo2.head } }] }));
    const boBody = path.join(fxBo.root, "bo-pr.md");
    fs.writeFileSync(boBody, "## Summary\n\nBlocking-open non-fixed2 stop test.\n");
    const boSpoof = spawnSync("bun", [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", boBody, "--run", "bo-spoof", "--since", new Date(nowMs - 120_000).toISOString(), "--reason", "fixed2"], { cwd: fxBo.repoDir, env: fxBo.env, encoding: "utf8", timeout: 30_000 });
    expect(boSpoof.status, String(boSpoof.stdout) + String(boSpoof.stderr)).toBe(3);
    const boPlain = spawnSync("bun", [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", boBody, "--run", "bo-plain", "--since", new Date(nowMs - 120_000).toISOString()], { cwd: fxBo.repoDir, env: fxBo.env, encoding: "utf8", timeout: 30_000 });
    expect(boPlain.status, String(boPlain.stdout) + String(boPlain.stderr)).toBe(0);
    const boPlainStop = fxBo.readLedger().stops.at(-1)!;
    expect(boPlainStop.reversible_opt_out).toBeUndefined();
    expect(boPlainStop.transient_refusal).toBe(true);
    expect(isPermanentStopLock(boPlainStop)).toBe(false);
    expect(isStopPermanentWithLedger(boPlainStop, fxBo.readLedger().stops, fxBo.readSummary().records)).toBe(false);
    // Still refuses unverified --reason fixed2 after the transient plain stop
    const boSpoofAfter = spawnSync("bun", [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", boBody, "--run", "bo-spoof-2", "--since", new Date(nowMs - 120_000).toISOString(), "--reason", "fixed2"], { cwd: fxBo.repoDir, env: fxBo.env, encoding: "utf8", timeout: 30_000 });
    expect(boSpoofAfter.status, String(boSpoofAfter.stdout) + String(boSpoofAfter.stderr)).toBe(3);
    // And after fixing the open blocker on a new commit, the branch is NOT permanently locked (can continue convergence)
    fxBo.commitFile("bo.ts", "export const bo = 3;\n", "bo3-fix");
    const boAfterFix = branchRounds.evaluateDispatchGate(fxBo.repoDir, fxBo.env, { base: "main", kind: "plan", nextStep: "full", prBody: fs.readFileSync(boBody, "utf8") });
    expect(boAfterFix?.allowed, boAfterFix?.reason).toBe(true);
    const stageNullFallthrough = branchRounds.evaluateDispatchGate(fxInv.repoDir, fxInv.env, { base: "main", kind: "stage", stage: "specialists" });
    expect(stageNullFallthrough?.allowed).toBe(false);
    expect(stageNullFallthrough?.reason).toContain("invalid_persisted_rollback_state");
    expect(stageNullFallthrough?.reversibleOptOut).toBeFalsy();
    expect(isReversibleTwoRoundCapReason(stageNullFallthrough?.reason)).toBe(false);
    // Without that state only the blocker still open on the reviewed commit refuses the same three calls; the count never does
    fs.rmSync(invStateFile);
    for (const call of [{ kind: "render", role: "red-team" }, { kind: "pass", voicesOnly: true, nextStep: "voices" }, { kind: "stage", stage: "specialists" }] as const) {
      const noCount = branchRounds.evaluateDispatchGate(fxInv.repoDir, fxInv.env, { base: "main", ...call });
      expect(noCount?.allowed, call.kind).toBe(false);
      expect(noCount?.reason, call.kind).toContain("convergence fail-closed: open blockers on reviewed HEAD must be fixed in a new commit");
      expect(noCount?.reason, call.kind).not.toMatch(/round review cap|third automated/);
    }

    // (q) clearLegacyStopLock prunes derived soft_stop_refusal cap-refusal entries when no non-soft local permanent stop exists
    const fxPrune = makeParityRepo("feat/t28-clear-legacy-prunes-soft-refusal");
    spawnSync("git", ["remote", "add", "origin", "https://github.com/example/t28-prune.git"], { cwd: fxPrune.repoDir, encoding: "utf8", timeout: 10_000 });
    const pr1 = fxPrune.commitFile("pr.ts", "export const pr = 1;\n", "pr1");
    const pr2 = fxPrune.commitFile("pr.ts", "export const pr = 2;\n", "pr2");
    // Claim bucket .repo-identity via the real writer first so hydrateExternalPrHistory updates the same ledger file
    branchRounds.recordExternalPrHistory(fxPrune.repoDir, fxPrune.env, { hasStopLock: true });
    const prSumBefore = branchRounds.readBranchRoundSummary(fxPrune.repoDir, fxPrune.env, { base: "main" })!;
    fs.writeFileSync(prSumBefore.file, JSON.stringify({
      v: 1, branch: prSumBefore.branch, slug: prSumBefore.slug, updated_at: tNowIso,
      external_prior_rounds: 2, external_prior_full: 2,
      external_prior_stop_locked: true, external_prior_hard_stop_locked: false,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: pr1.head, tree: pr1.tree, wtree: pr1.tree, started_at: new Date(nowMs - 120_000).toISOString(), completed_at: new Date(nowMs - 90_000).toISOString(), status: "issues_found", blocking_open: ["pr.ts:1:b1", "pr.ts:2:b2"], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: pr2.head, tree: pr2.tree, wtree: pr2.tree, started_at: new Date(nowMs - 80_000).toISOString(), completed_at: new Date(nowMs - 60_000).toISOString(), status: "issues_found", blocking_open: ["pr.ts:2:b2"], evidence_paths: [] },
      ],
      stops: [
        { at: new Date(nowMs - 55_000).toISOString(), head: pr2.head, tree: pr2.tree, rounds: 2, cap: 2, reason: "PR_ROUND_CAP: branch=feat/x reached the 2-round review cap (2/2)", unresolved_blockers: ["pr.ts:2:b2"], evidence_paths: [], source: "cap-refusal", reversible_opt_out: true },
        { at: new Date(nowMs - 30_000).toISOString(), head: pr2.head, tree: pr2.tree, rounds: 2, cap: 2, reason: "PR_ROUND_CAP: prior PR stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)", unresolved_blockers: ["pr.ts:2:b2"], evidence_paths: [], source: "cap-refusal", soft_stop_refusal: true },
      ],
    }, null, 2));
    const prFakeBin = path.join(fxPrune.root, "fake-bin");
    fs.mkdirSync(prFakeBin, { recursive: true });
    const prJsonPath = path.join(prFakeBin, "gh-out.json");
    const prHydBody = ["## Summary", "", "```gstack-receipt-runs", JSON.stringify({ head: pr2.head, tree: pr2.tree, run: "leg-pr", at: tNowIso, mark: "stop", review_loop: { passes: 2, blocking_found: 1, deferred: 0, rounds: 2 } }), "```"].join("\n");
    fs.writeFileSync(prJsonPath, JSON.stringify([{ number: 88, state: "OPEN", body: prHydBody }]));
    fs.writeFileSync(path.join(prFakeBin, "gh"), "#!/usr/bin/env bash\ncat " + JSON.stringify(prJsonPath) + "\n", { mode: 0o755 });
    const hydPrune = branchRounds.hydrateExternalPrHistory(fxPrune.repoDir, "main", { ...fxPrune.env, PATH: prFakeBin + ":" + (process.env.PATH ?? "") });
    expect(hydPrune.summary!.file).toBe(prSumBefore.file);
    const prunedLedger = JSON.parse(fs.readFileSync(hydPrune.summary!.file, "utf8"));
    expect(prunedLedger.external_prior_stop_locked).toBeUndefined();
    expect(prunedLedger.stops.some((s: { soft_stop_refusal?: true }) => s.soft_stop_refusal === true)).toBe(false);
    expect(prunedLedger.stops.some((s: { reversible_opt_out?: true }) => s.reversible_opt_out === true)).toBe(true);

    // (r) earliestRecordStartMs honors earlier superseded_attempts[].started_at under raw wall-clock caps & ignores invalid timestamps
    const t3hAgo = new Date(nowMs - 3 * 3600_000).toISOString();
    const t10mAgo = new Date(nowMs - 10 * 60_000).toISOString();
    const supRec = {
      head: "1".repeat(40), tree: "a".repeat(40), started_at: t10mAgo, status: "in_progress" as const,
      superseded_attempts: [{ started_at: t3hAgo, at: t10mAgo, reason: "incomplete_retry" }, { started_at: "not-a-date", at: t10mAgo, reason: "incomplete_retry" }],
    };
    expect(earliestRecordStartMs([supRec], nowMs)).toBe(Date.parse(t3hAgo));
    const guardRaw2h = checkActiveConvergenceGuard(fxMf.repoDir, { ...fxMf.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "2" }, {
      summary: { ...branchRounds.readBranchRoundSummary(fxMf.repoDir, fxMf.env)!, records: [supRec as any] },
      effectiveRound: 3, cleanUnchangedTree: true, nowMs,
    });
    expect(guardRaw2h.allowed).toBe(false);
    expect(guardRaw2h.reason).toContain("reached ceiling (2h)");
  }, 90_000);
});


