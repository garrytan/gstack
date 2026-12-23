/**
 * Which saved stops still hold: typed, permanent and unknown stops lock the local gate, the PR body and
 * shipping, while attempt-scoped and count-only stops do not; and how the user's time limit is measured.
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
import { convergenceStatePath } from "../lib/review-convergence-approvals";
import { checkSpendCeilings } from "../lib/review-convergence-bridge";
import { resolveAuthoritativeRowFindings } from "../lib/review-convergence-log";
import { isReceiptStopPermanentWithLedger, isStopPermanentWithLedger, type LocalStopMatchLike } from "../lib/review-convergence-voices";
import {
  MAX_UNKNOWN_ORPHAN_SECONDS,
  computeActiveReviewSeconds,
  resolveRoundLastActivityMs,
  isAttemptScopedStopReason,
  isHardPermanentStopLock,
  isPermanentConvergenceStop,
  isPermanentStopLock,
  isTransientOrReversibleStop,
  isTransientOrReversibleStopReason,
  sanitizeStopReason,
  type ShadowBranchStop,
} from "../lib/review-convergence-types";
import { earliestRecordStartMs, isMachineLocalRefusalReason } from "../lib/review-stop-policy";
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

function seedTwoRounds(branch: string) {
  const nowMs = Date.now();
  const fx = makeParityRepo(branch);
  const h1 = fx.head();
  const t1 = fx.tree();
  const ts1 = new Date(nowMs - 120_000).toISOString();
  const r1Findings = makeFindings(6, "conv", h1, "high");
  fx.appendReviewRow(mkVerifiedRow({ pass: 1, head: h1, tree: t1, ts: ts1, findings: r1Findings }));

  const c2 = fx.commitFile("app.ts", "export const v = 2;\n", "r2 converging fix");
  const ts2 = new Date(nowMs - 60_000).toISOString();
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
  fx.appendReviewRow(mkVerifiedRow({ pass: 2, head: c2.head, tree: c2.tree, ts: ts2, findings: r2Findings }));
  fx.writeRoundsLedger([
    { id: "r1", round_kind: "full", source: "dispatch", head: h1, tree: t1, wtree: t1, started_at: ts1, completed_at: ts1, status: "issues_found", blocking_open: r1Findings.map((f) => f.root_cause_id), evidence_paths: [] },
    { id: "r2", round_kind: "full", source: "dispatch", head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: ts2, completed_at: ts2, status: "issues_found", blocking_open: r1Findings.slice(4).map((f) => f.root_cause_id), evidence_paths: [] },
  ]);
  return { fx, h1, t1, h2: c2.head, t2: c2.tree, r1Findings, r2Findings, ts1, ts2, nowMs };
}

/** True when any saved stop, or any stop in the PR body, still locks the branch. */
const holds = (stops: readonly LocalStopMatchLike[], prBody = ""): boolean =>
  stops.some((s) => isStopPermanentWithLedger(s, stops)) || receiptRuns(prBody).some((r) => isReceiptStopPermanentWithLedger(r, stops));

describe("which saved stops still hold", () => {
  test("a stop from an attempt that has since changed lets the next review start and stays in the history", () => {
    for (const [i, why] of ["stop_risk_escalation", "hard_stop_after_r4", "convergence stopped (stop_lineage_violation: missing_supersedes_lineage)"].entries()) {
      const s = seedTwoRounds(`feat/attempt-scoped-${i}`);
      const reason = `PR_ROUND_CAP: branch=${s.fx.branch} rounds=2/2 (${why})`;
      branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason });
      const priorStops = s.fx.readLedger().stops;
      expect(priorStops.map((st) => st.reason)).toEqual([reason]);
      const prBody = mkPrStopBody({ head: s.h2, tree: s.t2, run: "attempt-stop", reason });
      const priorLog = fs.readFileSync(s.fx.reviewLogPath(), "utf8");

      s.fx.commitFile("app.ts", "export const v = 3;\n", "r3");
      for (const body of [undefined, prBody]) {
        const gate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, { kind: "pass", nextStep: "full", base: "main", prBody: body });
        expect(gate?.allowed, gate?.reason).toBe(true);
        expect(gate?.mode).toBe("normal");
      }
      const out = path.join(s.fx.root, "out-p3");
      fs.mkdirSync(out, { recursive: true });
      const rec = branchRounds.recordDispatchedRound(s.fx.repoDir, s.fx.env, {
        out, passId: "p3", ledger: path.join(out, "review-ledger.jsonl"), merged: path.join(out, "merged.jsonl"), base: "main", nextStep: "full", pass: 2, last: "full",
      });
      expect(rec.ok, rec.gate.reason).toBe(true);
      expect(s.fx.readLedger().stops).toEqual(priorStops);
      expect(fs.readFileSync(s.fx.reviewLogPath(), "utf8")).toBe(priorLog);
    }
  }, 30_000);

  test("a saved counter-reset or tampering stop still refuses the next commit, locally and from the PR body", () => {
    for (const [i, why] of ["stop_lineage_violation: counter_reset_detected,missing_supersedes_lineage", "stop_anti_hindsight_violation: anti_hindsight_violation"].entries()) {
      const s = seedTwoRounds(`feat/integrity-stop-${i}`);
      const reason = `PR_ROUND_CAP: branch=${s.fx.branch} rounds=2/2 (convergence stopped (${why}))`;
      const prBody = mkPrStopBody({ head: s.h2, tree: s.t2, run: "integrity-stop", reason });
      s.fx.commitFile("app.ts", "export const v = 3;\n", "r3");
      const gate = (body?: string) => branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, { kind: "pass", nextStep: "full", base: "main", prBody: body });
      const hosted = gate(prBody);
      expect(hosted?.allowed).toBe(false);
      expect(hosted?.reason).toContain("stop_retroactive_unlock_forbidden");
      branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason });
      s.fx.commitFile("app.ts", "export const v = 4;\n", "r4");
      const local = gate();
      expect(local?.allowed).toBe(false);
      expect(local?.reason).toContain("stop_retroactive_unlock_forbidden");
    }
  }, 30_000);

  test("T9: attempt-scoped stops and config typos do not lock, saved locally or in the PR body", () => {
    const h1 = "1".repeat(40);
    const t1 = "a".repeat(40);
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
      const capStop: ShadowBranchStop = { at: new Date().toISOString(), head: h1, tree: t1, rounds: 2, reason, unresolved_blockers: ["b1"], source: "cap-refusal" };
      const prBody = mkPrStopBody({ head: h1, tree: t1, run: "t9", reason });

      expect(isPermanentStopLock(capStop), `policy(${reason})`).toBe(false);
      expect(isPermanentConvergenceStop(capStop), `local(${reason})`).toBe(false);
      expect(isReceiptStopPermanentWithLedger({ mark: "stop", reason, review_loop: { passes: 2, blocking_found: 1 } }), `hosted(${reason})`).toBe(false);
      expect(holds([capStop], prBody), `together(${reason})`).toBe(false);
    }
  }, 30_000);

  test("T10: permanent stops lock everywhere; machine-local ones lock only from the PR body; reversible and passing ones never lock", () => {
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
      const stop: ShadowBranchStop = { at: new Date().toISOString(), head: h1, tree: t1, rounds: 2, reason, unresolved_blockers: [], source: "cap-refusal" };
      const prBody = mkPrStopBody({ head: h1, tree: t1, run: "t10-perm", reason });

      expect(isPermanentStopLock(stop), `policy(${reason})`).toBe(true);
      expect(isPermanentConvergenceStop(stop), `local(${reason})`).toBe(true);
      expect(isReceiptStopPermanentWithLedger({ mark: "stop", reason, review_loop: { passes: 1, blocking_found: 0 } }), `hosted(${reason})`).toBe(true);
      expect(holds([stop], prBody), `together(${reason})`).toBe(true);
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
      const stop: ShadowBranchStop = { at: new Date().toISOString(), head: h1, tree: t1, rounds: 2, reason, unresolved_blockers: [], source: "cap-refusal" };
      const prBody = mkPrStopBody({ head: h1, tree: t1, run: "t10-local", reason });
      const hostedPermanent = !/persisted_state_corrupt_json/i.test(reason);

      expect(isMachineLocalRefusalReason(reason), `machineLocal(${reason})`).toBe(true);
      expect(isPermanentStopLock(stop), `policy(${reason})`).toBe(false);
      expect(isPermanentConvergenceStop(stop), `local(${reason})`).toBe(false);
      expect(holds([stop]), `together(${reason})`).toBe(false);
      expect(isReceiptStopPermanentWithLedger({ mark: "stop", reason, review_loop: { passes: 1, blocking_found: 0 } }), `hosted(${reason})`).toBe(hostedPermanent);
      expect(holds([stop], prBody), `together-hosted(${reason})`).toBe(hostedPermanent);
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
      const stop: ShadowBranchStop = { at: new Date().toISOString(), head: h1, tree: t1, rounds: 2, reason, unresolved_blockers: [], source: "cap-refusal" };
      const prBody = mkPrStopBody({ head: h1, tree: t1, run: "t10-rev", reason });

      expect(isPermanentStopLock(stop), `policy(${reason})`).toBe(false);
      expect(isPermanentConvergenceStop(stop), `local(${reason})`).toBe(false);
      expect(isReceiptStopPermanentWithLedger({ mark: "stop", reason, review_loop: { passes: 2, blocking_found: 1 } }), `hosted(${reason})`).toBe(false);
      expect(holds([stop], prBody), `together(${reason})`).toBe(false);
    }
  }, 30_000);

  test("T11: a person's stop stays locked locally and in the PR body and no --reason downgrades it; a saved elapsed-limit stop keeps its reason", () => {
    const fx = makeParityRepo("feat/t11-d1-human-stop");
    const h1 = fx.head();
    const t1 = fx.tree();
    const ts1 = new Date(Date.now() - 60_000).toISOString();
    fx.appendReviewRow(mkVerifiedRow({ pass: 1, head: h1, tree: t1, ts: ts1, findings: [], status: "clean" }));

    const prBodyPath = path.join(fx.root, "pr-body.md");
    fs.writeFileSync(prBodyPath, "## Summary\n\nHuman stop test.\n");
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
    expect(isReceiptStopPermanentWithLedger(runs.at(-1)!)).toBe(true);

    const ledAfterStop = fx.readLedger();
    const localStop = ledAfterStop.stops.at(-1)!;
    expect(localStop.source).toBe("stop");
    expect(localStop.reason).toBe(humanReason);
    expect(isPermanentConvergenceStop(localStop)).toBe(true);
    expect(holds(ledAfterStop.stops)).toBe(true);

    // An approved read-only review of the next commit does not lift the stop
    const c2 = fx.commitFile("app.ts", "export const v = 2;\n", "h2 after human stop");
    const roAuth = spawnSync(
      "bun",
      [...bunIsolationArgs(), APPROVALS_BIN, "add", "--ask", "read-only verify", "--words", "approve read-only", "--by", "Captain", "--scope", `read_only_review ${c2.head}`, "--outcome", "approved"],
      { cwd: fx.repoDir, env: fx.env, encoding: "utf8", timeout: 30_000 },
    );
    expect(roAuth.status, String(roAuth.stdout) + String(roAuth.stderr)).toBe(0);

    const localCap = branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { branch: fx.branch, head: c2.head, tree: c2.tree, base: "main" });
    expect(localCap.blocked).toBe(true);
    if (localCap.blocked) expect(localCap.reason).toContain("stop_retroactive_unlock_forbidden");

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
      expect(isReceiptStopPermanentWithLedger(latestRun)).toBe(true);
      const latestLocal = fx.readLedger().stops.at(-1)!;
      expect(latestLocal.reason).toBe(humanReason);
      expect(latestLocal.reversible_opt_out).toBeUndefined();
      expect(isPermanentConvergenceStop(latestLocal)).toBe(true);
    }

    // gstack-ship-receipt stop never drops an existing real permanent convergence stop reason (stop_objective_elapsed_ceiling)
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
    expect(isReceiptStopPermanentWithLedger(costRun)).toBe(true);
    expect(fxCost.readLedger().stops.at(-1)?.reason).toContain("stop_objective_elapsed_ceiling");
  }, 30_000);

  test("T13: a saved count stop does not hold back round 3; permanent and typed stops still do", () => {
    const s = seedTwoRounds("feat/t13-legacy-cap-unlock");
    const legacyReason = `PR_ROUND_CAP: branch=${s.fx.branch} rounds=2/2 head=${s.h2} tree=${s.t2} wtree=${s.t2} dirty=false (branch ${s.fx.branch} reached the 2-round review cap (2/2) at head ${s.h2.slice(0, 12)} tree ${s.t2.slice(0, 12)}; refusing further automated review dispatch until human disposition)`;
    const legacyCleanReason = `PR_ROUND_CAP: branch=${s.fx.branch} rounds=2/2 head=${s.h2} tree=${s.t2} wtree=${s.t2} dirty=false (branch ${s.fx.branch} already spent 2/2 review rounds and holds valid clean evidence on exact HEAD ${s.h2.slice(0, 12)} tree ${s.t2.slice(0, 12)}; refusing a third automated review round)`;

    for (const reason of [legacyReason, legacyCleanReason]) {
      const capStop: ShadowBranchStop = { at: new Date(s.nowMs - 5_000).toISOString(), head: s.h2, tree: s.t2, rounds: 2, reason, unresolved_blockers: ["rc-1"], source: "cap-refusal" };
      const prBody = mkPrStopBody({ head: s.h2, tree: s.t2, run: "legacy-111", reason });
      expect(isTransientOrReversibleStopReason(reason), `reason(${reason})`).toBe(true);
      expect(isTransientOrReversibleStop(capStop), `stop(${reason})`).toBe(true);
      expect(isPermanentStopLock(capStop)).toBe(false);
      expect(isPermanentConvergenceStop(capStop)).toBe(false);
      expect(isReceiptStopPermanentWithLedger({ mark: "stop", reason, review_loop: { passes: 2, blocking_found: 1 } })).toBe(false);
      expect(holds([capStop], prBody)).toBe(false);
    }

    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: legacyReason });
    const hostedLegacyBody = mkPrStopBody({ head: s.h2, tree: s.t2, run: "legacy-111", reason: legacyReason });
    s.fx.commitFile("app.ts", "export const v = 3;\n", "r3");
    const gate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, {
      base: "main", kind: "pass", nextStep: "full", pass: 2, last: "full", prBody: hostedLegacyBody,
    });
    expect(gate?.allowed, gate?.reason).toBe(true);
    expect(gate?.mode).toBe("normal");

    const craftedPerm = `PR_ROUND_CAP: branch=feat/x rounds=2/2 (convergence stopped (stop_critical_defect: unresolved_critical_defect); reached the 2-round review cap (2/2))`;
    expect(isTransientOrReversibleStopReason(craftedPerm)).toBe(false);
    expect(isPermanentStopLock({ source: "cap-refusal", reason: craftedPerm, rounds: 2 })).toBe(true);
    const d1Human: ShadowBranchStop = { at: new Date().toISOString(), head: s.h2, tree: s.t2, rounds: 1, reason: "Human stop: architecture rejected", unresolved_blockers: [], source: "stop" };
    expect(isTransientOrReversibleStop(d1Human)).toBe(false);
    expect(isPermanentStopLock(d1Human)).toBe(true);
    expect(isPermanentStopLock({ source: "stop", rounds: 2, reason: "PR_ROUND_CAP", unresolved_blockers: ["rc-1"] })).toBe(false);
  }, 30_000);

  test("T15: an old review row with only a findings count is counted as a round; malformed counts are refused", () => {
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

    expect(resolveAuthoritativeRowFindings({ status: "issues_found", findings: -1, via: null }, fx.stateRoot, fx.repoDir).ok).toBe(false);
    expect(resolveAuthoritativeRowFindings({ status: "issues_found", findings: 1.5, via: null }, fx.stateRoot, fx.repoDir).ok).toBe(false);
    expect(resolveAuthoritativeRowFindings({ status: "issues_found", findings: "4", via: null }, fx.stateRoot, fx.repoDir).ok).toBe(false);
    expect(resolveAuthoritativeRowFindings({ status: "issues_found", findings: 500, via: null }, fx.stateRoot, fx.repoDir).ok).toBe(false);
    expect(resolveAuthoritativeRowFindings({ status: "clean", findings: 0, issues_found: 2, via: null }, fx.stateRoot, fx.repoDir).ok).toBe(false);
    expect(resolveAuthoritativeRowFindings({ status: "clean", findings: 0, via: null }, fx.stateRoot, fx.repoDir)).toEqual({ ok: true, findings: [] });
    expect(resolveAuthoritativeRowFindings({ status: "clean", findings: 2, findings_fixed: 2, via: null }, fx.stateRoot, fx.repoDir)).toEqual({ ok: true, findings: [] });

  }, 30_000);

  test("T16: no time limit applies unless the user set one; a set or saved limit counts wall-clock time and an invalid one refuses", () => {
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
    const limited = (hours: string, summary = sum) => checkSpendCeilings({ ...fx.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: hours }, summary, [], nowMs);
    expect(computeActiveReviewSeconds(sum.records, nowMs)).toBe(1800);
    expect(checkSpendCeilings(fx.env, sum, [], nowMs)).toBeNull();
    expect(limited("12")).toContain("reached ceiling (12h)");
    for (const bad of ["bogus", "0"]) expect(limited(bad)).toContain("invalid GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS");

    const stateFile = convergenceStatePath(fx.env, fx.slug, fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ pilot_config: { max_cumulative_elapsed_hours: 12 } }) + "\n");
    expect(checkSpendCeilings(fx.env, sum, [], nowMs)).toContain("reached ceiling (12h)");
    fs.rmSync(stateFile, { force: true });

    const at = (hoursAgo: number) => new Date(nowMs - hoursAgo * 3600_000).toISOString();
    const longSum = { ...sum, records: [{ ...sum.records[0]!, started_at: at(30), completed_at: at(17) }, { ...sum.records[1]!, started_at: at(13), completed_at: at(1) }] };
    expect(computeActiveReviewSeconds(longSum.records, nowMs)).toBe(25 * 3600);
    expect(checkSpendCeilings(fx.env, longSum, [], nowMs)).toBeNull();
    expect(limited("24", longSum)).toContain("reached ceiling (24h)");

    const spent = { ...sum, carried_costs: { review_cost_usd: 2.09 + 5.97, implementation_cost_usd: 1.94, elapsed_wall_seconds: 0 } };
    expect(2.09 + 5.97 + 1.94).toBeLessThan(10);
    const capped = (usd: string) => checkSpendCeilings({ ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: usd }, spent as typeof sum, [], nowMs);
    expect(capped("10")).toContain("spending limit reached");
    expect(capped("10.01")).toBeNull();
    const live = (cost: string) => checkSpendCeilings({ ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: "10.0000001", GSTACK_OBJECTIVE_LIST_COST_USD: cost }, sum, [], nowMs);
    expect(live("10.0000001")).toContain("spending limit reached");
    expect(live("10.0000002")).toContain("spending limit reached");
    expect(live("9.99")).toBeNull();
  }, 30_000);

  test("T18: open findings at a stopped commit refuse another review there; the fix commit is reviewed", () => {
    const s = seedTwoRounds("feat/t18-open-findings-at-stop");
    const gate = () => branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, { base: "main", kind: "plan", nextStep: "full" });
    const c3 = s.fx.commitFile("app.ts", "export const v = 33;\n", "r3 fix prior blockers");
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: "PR_ROUND_CAP: review_cap_mode=fixed2" });
    const led = s.fx.readLedger();
    expect(led.stops.at(-1)?.head).toBe(c3.head);
    expect(led.stops.at(-1)?.unresolved_blockers.length).toBeGreaterThan(0);
    expect(gate()?.allowed, gate()?.reason).toBe(true);

    led.stops = [{ ...led.stops.at(-1)!, reason: "PR_ROUND_CAP", unresolved_blockers: ["app.ts:99:fresh-h3-blocker"] }];
    led.rounds.push({ id: "r3-finding", round_kind: "full", source: "dispatch", head: c3.head, tree: c3.tree, wtree: c3.tree, started_at: new Date().toISOString(), completed_at: new Date().toISOString(), status: "issues_found", blocking_open: ["app.ts:99:fresh-h3-blocker"], evidence_paths: [] });
    fs.writeFileSync(s.fx.ledgerPath(), JSON.stringify(led, null, 2) + "\n");
    expect(gate()?.allowed).toBe(false);
    expect(gate()?.reason).toContain("open blocking findings at this commit need a fix before another review");
    s.fx.commitFile("app.ts", "export const v = 34;\n", "r4 fix the fresh blocker");
    expect(gate()?.allowed, gate()?.reason).toBe(true);
  }, 30_000);

  test("T19: a clean voice row with only informational findings has none open; any blocking count without a list is refused", () => {
    const fx = makeParityRepo("feat/t19-clean-informational-voice");
    expect(resolveAuthoritativeRowFindings({
      status: "clean", issues_found: 0, critical: 0, informational: 12, findings: [],
    }, fx.stateRoot, fx.repoDir)).toEqual({ ok: true, findings: [] });

    for (const bad of [
      { status: "clean", issues_found: 1, informational: 0, findings: [] },
      { status: "clean", critical: 1, informational: 0, findings: [] },
      { status: "clean", findings_open: 1, informational: 0, findings: [] },
      { status: "clean", blocking_count: 1, informational: 0, findings: [] },
      { status: "issues_found", issues_found: 0, informational: 12, findings: [] },
    ]) {
      const res = resolveAuthoritativeRowFindings(bad, fx.stateRoot, fx.repoDir);
      expect(res.ok, JSON.stringify(bad)).toBe(false);
      if (!res.ok) expect(res.reason).toBe("review_row_missing_findings_payload");
    }
  }, 30_000);
  test("T21: clean rows with a findings count have none open; a voice row with a critical count is refused and a review row keeps its critical", () => {
    const fx = makeParityRepo("feat/t21-clean-scalar-and-order");
    // Step-11 adversarial-review / edge-case-audit / review rows often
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

    // A non-clean legacy review row with status="issues_found", findings=4 synthesizes 4 open blockers
    const nonCleanRes = resolveAuthoritativeRowFindings({ skill: "review", via: null, status: "issues_found", findings: 4 }, fx.stateRoot, fx.repoDir);
    expect(nonCleanRes.ok).toBe(true);
    if (nonCleanRes.ok) {
      expect(nonCleanRes.findings.length).toBe(4);
      expect(nonCleanRes.findings.every((f) => f.severity === "high" && f.blocking === true && f.status === "open")).toBe(true);
    }

    // A non-clean codex-review scalar row with critical=1 MUST fail closed (never downgrade critical->high);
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
  }, 30_000);

  test("T22: contradictory findings counts are refused, and a latest round with only a count blocks shipping", () => {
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
  }, 30_000);

  test("T23: a stop reason is validated and redacted, a person's words stay a person's stop, and a later clean receipt does not lift it", () => {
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
    expect(isReceiptStopPermanentWithLedger(postedStop)).toBe(true);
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
      "## Summary", "", "Stop without a reason.", "",
      "```gstack-receipt-runs",
      JSON.stringify({ head: b1.head, tree: b1.tree, run: "bare-cap-stop", at: new Date().toISOString(), mark: "stop", review_loop: { passes: 2, blocking_found: 1, deferred: 0, rounds: 2 } }),
      "```",
    ].join("\n");
    expect(isReceiptStopPermanentWithLedger({ mark: "stop", review_loop: { passes: 2, blocking_found: 1 } })).toBe(false);
    expect(isHardPermanentStopLock({ source: "stop", mark: "stop", review_loop: { passes: 2, blocking_found: 1 } })).toBe(false);
    const gBareAuto = branchRounds.evaluateDispatchGate(fxBare.repoDir, fxBare.env, { base: "main", kind: "pass", nextStep: "full", prBody: bareBody });
    expect(gBareAuto?.allowed, gBareAuto?.reason).toBe(true);
    expect(branchRounds.unresolvedCapStopAt(fxBare.repoDir, fxBare.env, { branch: fxBare.branch, head: b2.head, tree: b2.tree, body: bareBody, base: "main" }).blocked).toBe(false);
  }, 60_000);

  test("T24: an attempt-scoped stop inherited by gstack-ship-receipt stop does not lock, and old rows with a short commit are read in order", () => {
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
    expect(isPermanentStopLock({ source: "cap-refusal", reason: "convergence fail-closed: persisted_rollback_active", rounds: 2 })).toBe(false);
    expect(isPermanentStopLock({ source: "cap-refusal", reason: "convergence fail-closed: persisted_state_unreadable", rounds: 2 })).toBe(true);
    expect(isAttemptScopedStopReason("convergence fail-closed: persisted_rollback_active")).toBe(false);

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
    const s = seedTwoRounds("feat/t24-r2-r3-head-lineage");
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
    expect(isReceiptStopPermanentWithLedger(r2Marker)).toBe(false);

    const ledR3 = s.fx.readLedger();
    const attemptCap = ledR3.stops.find((st) => st.source === "cap-refusal")!;
    expect(attemptCap.unresolved_blockers.length).toBeGreaterThan(0);
    expect(branchStarts.isSupersededCapRefusal(attemptCap, c3, { records: [] })).toBe(true);
  }, 60_000);

  test("T25: a PR-body stop without a reason never locks; a person's stop and a saved critical stop beside it do", () => {
    const s = seedTwoRounds("feat/t25-catch14-legacy-reasonless-stop");
    const legacyCapReason = "PR_ROUND_CAP: branch=feat/t25-catch14-legacy-reasonless-stop already spent 2/2 review rounds (2 full, 0 scoped); refusing a third automated review round";
    // The saved ledger holds a count refusal and a bare count stop
    branchRounds.recordCapRefusal(s.fx.repoDir, s.fx.env, { reason: legacyCapReason });
    branchRounds.recordBranchStop(s.fx.repoDir, s.fx.env, {
      run: "ship-legacy-112", head: s.h2, tree: s.t2, passes: 2, unresolvedBlockers: ["app.ts:1:b1"], reason: "PR_ROUND_CAP",
    });
    // The PR body holds the same stop without a reason
    const legacyPrBody = [
      "## Summary", "", "Stopped PR.", "",
      "```gstack-receipt-runs",
      JSON.stringify({ head: s.h2, tree: s.t2, run: "ship-legacy-112", at: new Date().toISOString(), mark: "stop", review_loop: { passes: 2, blocking_found: 1, deferred: 0, rounds: 2 } }),
      "```",
    ].join("\n");
    const led = s.fx.readLedger();
    const bodyRun = receiptRuns(legacyPrBody)[0]!;

    for (const stops of [led.stops, []]) expect(isReceiptStopPermanentWithLedger(bodyRun, stops)).toBe(false);
    expect(isReceiptStopPermanentWithLedger({ ...bodyRun, explicit_human_stop: true }, led.stops)).toBe(true);
    expect(led.stops.some((st) => isStopPermanentWithLedger(st, led.stops))).toBe(false);
    expect(holds(led.stops, legacyPrBody)).toBe(false);

    const sum = s.fx.readSummary(legacyPrBody);
    expect(sum.external_prior_stop_locked).toBeUndefined();
    s.fx.commitFile("app.ts", "export const v = 3;\n", "r3");
    const gate = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, {
      base: "main", kind: "pass", nextStep: "full", pass: 2, last: "full", prBody: legacyPrBody,
    });
    expect(gate?.allowed, gate?.reason).toBe(true);
    expect(gate?.mode).toBe("normal");

    // Negative control 1: a person's stop in the PR body stays locked beside a saved count stop
    const explicitHumanBody = mkPrStopBody({ head: s.h2, tree: s.t2, run: "ship-d1-human", reason: "Human stop: security issue — implementation rejected" });
    expect(isReceiptStopPermanentWithLedger(receiptRuns(explicitHumanBody)[0]!, led.stops)).toBe(true);
    expect(holds(led.stops, explicitHumanBody)).toBe(true);
    const gateHuman = branchRounds.evaluateDispatchGate(s.fx.repoDir, s.fx.env, {
      base: "main", kind: "pass", nextStep: "full", pass: 2, last: "full", prBody: explicitHumanBody,
    });
    expect(gateHuman?.allowed).toBe(false);
    expect(gateHuman?.reason).toContain("stop_retroactive_unlock_forbidden");

    // Negative control 2: a saved critical stop holds beside a PR-body stop without a reason
    const ledWithPerm = {
      ...led,
      stops: [...led.stops, { at: new Date().toISOString(), head: s.h2, tree: s.t2, rounds: 2, reason: "PR_ROUND_CAP: convergence stopped (stop_critical_defect)", unresolved_blockers: ["c1"], evidence_paths: [], source: "cap-refusal" as const }],
    };
    expect(holds(ledWithPerm.stops, legacyPrBody)).toBe(true);
  }, 30_000);

  test("T26: a PR stop lock holds behind a clean PR body", () => {
    const nowMs = Date.now();
    const fxRoExt = makeParityRepo("feat/t26-ext-lock");
    const ro1 = fxRoExt.commitFile("ro.ts", "export const r = 1;\n", "ro1");
    const cleanPrBody = "## Summary\n\nClean current PR body with no stop marker.\n";
    const gHostedLock = branchRounds.evaluateDispatchGate(fxRoExt.repoDir, fxRoExt.env, {
      base: "main", kind: "pass", nextStep: "full", prBody: cleanPrBody,
      hosted: { prNumber: 2, hasStopLock: true, queried: true },
    });
    expect(gHostedLock?.allowed).toBe(false);
    expect(gHostedLock?.reason).toContain("stop_retroactive_unlock_forbidden");
    fs.mkdirSync(path.dirname(fxRoExt.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxRoExt.ledgerPath(), JSON.stringify({
      v: 1, branch: fxRoExt.branch, slug: fxRoExt.slug, updated_at: new Date().toISOString(),
      rounds: [], stops: [], external_prior_stop_locked: true,
    }, null, 2) + "\n");
    const gLedgerLock = branchRounds.evaluateDispatchGate(fxRoExt.repoDir, fxRoExt.env, {
      base: "main", kind: "pass", nextStep: "full", prBody: cleanPrBody,
    });
    expect(gLedgerLock?.allowed).toBe(false);
    expect(gLedgerLock?.reason).toContain("stop_retroactive_unlock_forbidden");

    fxRoExt.commitFile("ro.ts", "export const r = 2;\n", "ro2");
    const twoRounds = [
      { id: "c1", round_kind: "full", source: "dispatch", head: ro1.head, tree: ro1.tree, wtree: ro1.tree, started_at: new Date(nowMs - 120_000).toISOString(), completed_at: new Date(nowMs - 90_000).toISOString(), status: "clean", blocking_open: [], evidence_paths: [] },
      { id: "c2", round_kind: "full", source: "dispatch", head: ro1.head, tree: ro1.tree, wtree: ro1.tree, started_at: new Date(nowMs - 80_000).toISOString(), completed_at: new Date(nowMs - 60_000).toISOString(), status: "clean", blocking_open: [], evidence_paths: [] },
    ];
    fs.writeFileSync(fxRoExt.ledgerPath(), JSON.stringify({ v: 1, branch: fxRoExt.branch, slug: fxRoExt.slug, updated_at: new Date().toISOString(), rounds: twoRounds, stops: [] }, null, 2) + "\n");
    const gCapHostedHard = branchRounds.evaluateDispatchGate(fxRoExt.repoDir, fxRoExt.env, {
      base: "main", kind: "pass", nextStep: "full", prBody: cleanPrBody,
      hosted: { prNumber: 2, hasStopLock: true, hasHardStopLock: true, queried: true },
    });
    expect(gCapHostedHard?.allowed).toBe(false);
    expect(gCapHostedHard?.reason).toContain("stop_retroactive_unlock_forbidden");
    for (const hardFlag of [true, undefined] as const) {
      fs.writeFileSync(fxRoExt.ledgerPath(), JSON.stringify({
        v: 1, branch: fxRoExt.branch, slug: fxRoExt.slug, updated_at: new Date().toISOString(),
        rounds: twoRounds, stops: [], external_prior_stop_locked: true,
        ...(hardFlag !== undefined ? { external_prior_hard_stop_locked: hardFlag } : {}),
      }, null, 2) + "\n");
      const gCapLedgerHard = branchRounds.evaluateDispatchGate(fxRoExt.repoDir, fxRoExt.env, {
        base: "main", kind: "pass", nextStep: "full", prBody: cleanPrBody,
      });
      expect(gCapLedgerHard?.allowed, `hardFlag=${String(hardFlag)}`).toBe(false);
      expect(gCapLedgerHard?.reason).toContain("stop_retroactive_unlock_forbidden");
    }
    // A pre-ledger absent-via scalar blocker row AND via:null row with later dispatched commit stay visible in readShipReviewRows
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

    // A clean receipt written before a permanent PR stop does not lift it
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

    const fxM = makeParityRepo("feat/t26-interrupted-manifest");
    const mfDir = path.join(fxM.root, "p2");
    fs.mkdirSync(mfDir, { recursive: true });
    const mfPath = path.join(mfDir, "pass-manifest.json");
    const ledFile = path.join(mfDir, "review-ledger.jsonl");
    fs.writeFileSync(ledFile, JSON.stringify({ event: "rendered", role: "specialist-batched" }) + "\n");
    const startUuid = "11111111-2222-4333-8444-555555555555";
    const meta = { out: mfDir, ledger: ledFile, diff_base: fxM.head(), bound_head: fxM.head(), bound_tree: fxM.tree(), log_starts: { review: startUuid } };
    const unconsumed = [{ token: startUuid, file: fxM.reviewLogPath(), branch: fxM.branch, skill: "review", wtree: fxM.tree(), started_at: new Date().toISOString() }];
    expect(branchStarts.matchesOriginalInterruptedManifest(fxM.repoDir, mfPath, meta, [])).toBe(false);
    expect(branchStarts.matchesOriginalInterruptedManifest(fxM.repoDir, mfPath, meta, unconsumed)).toBe(true);
  }, 60_000);

  test("T27: a person's stop outlives a ruling, unreadable voice counts block, permanent stops are saved after a bare one, and carry refuses past a permanent stop", () => {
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
    // 4. appendCapRefusalStop persists permanent stop_objective_elapsed_ceiling and distinct machine-local cost ceiling after bare PR_ROUND_CAP on same (head, tree)
    const fxCap = makeParityRepo("feat/t27-cap-refusal-perm-dedup");
    branchRounds.recordCapRefusal(fxCap.repoDir, fxCap.env, { reason: "PR_ROUND_CAP" });
    branchRounds.recordCapRefusal(fxCap.repoDir, fxCap.env, { reason: "PR_ROUND_CAP: (convergence stopped (stop_objective_cost_ceiling: objective_cost_ceiling_reached))" });
    expect(fxCap.readLedger().stops.some((st) => (st.reason ?? "").includes("stop_objective_cost_ceiling"))).toBe(true);
    branchRounds.recordCapRefusal(fxCap.repoDir, fxCap.env, { reason: "PR_ROUND_CAP: (convergence stopped (stop_objective_elapsed_ceiling: objective_elapsed_ceiling_reached))" });
    expect(fxCap.readLedger().stops.some((st) => isPermanentConvergenceStop(st))).toBe(true);

    // 5. A branch name that contains fixed2 does not turn a critical stop into a count stop
    const hA = "a".repeat(40), tA = "b".repeat(40), hB = "c".repeat(40), tB = "d".repeat(40);
    expect(isPermanentStopLock({ source: "cap-refusal", reason: "PR_ROUND_CAP: branch=feat/fixed2-migration rounds=2/2 (convergence stopped (stop_critical_defect: unresolved_critical_defect))" })).toBe(true);

    // 6. PERMANENT_CONVERGENCE_STOP_RE covers persisted symlink/path-unsafe/invalid_project_slug fail-closed stops
    for (const reason of [
      "convergence fail-closed: persisted_state_symlink_or_oversize",
      "convergence fail-closed: persisted_state_path_unsafe",
      "convergence fail-closed: invalid_project_slug",
    ]) {
      expect(isPermanentConvergenceStop({ source: "cap-refusal", reason, rounds: 2 }), reason).toBe(true);
      expect(isAttemptScopedStopReason(reason), reason).toBe(false);
    }

    // 7. Reading the hosted PR body saves whether its stop is a hard one, and clears a saved lock whose stop no longer holds
    const fxHyd = makeParityRepo("feat/t27-hydrate-tristate");
    spawnSync("git", ["remote", "add", "origin", "https://github.com/example/t27-hyd.git"], { cwd: fxHyd.repoDir, encoding: "utf8", timeout: 10_000 });
    const h1 = fxHyd.commitFile("h.ts", "export const h = 1;\n", "h1");
    fxHyd.commitFile("h.ts", "export const h = 2;\n", "h2");
    const fakeBin = path.join(fxHyd.root, "fake-bin");
    fs.mkdirSync(fakeBin, { recursive: true });
    const typedBodyJson = JSON.stringify([{
      number: 77, state: "OPEN",
      body: ["## Summary", "", "Typed stop.", "", "```gstack-receipt-runs", JSON.stringify({ head: h1.head, tree: h1.tree, run: "run-typed", at: tNow, mark: "stop", reason: "owner hold", review_loop: { passes: 2, blocking_found: 1, deferred: 0, rounds: 2 } }), "```"].join("\n"),
    }]);
    const typedJsonPath = path.join(fakeBin, "gh-out.json");
    fs.writeFileSync(typedJsonPath, typedBodyJson);
    fs.writeFileSync(path.join(fakeBin, "gh"), "#!/usr/bin/env bash\ncat " + JSON.stringify(typedJsonPath) + "\n", { mode: 0o755 });
    const envWithGh = { ...fxHyd.env, PATH: fakeBin + ":" + (process.env.PATH ?? "") };
    const hyd = branchRounds.hydrateExternalPrHistory(fxHyd.repoDir, "main", envWithGh);
    expect(hyd.hosted?.hasStopLock).toBe(true);
    expect(hyd.hosted?.hasHardStopLock).toBe(true);
    expect(JSON.parse(fs.readFileSync(hyd.summary!.file, "utf8")).external_prior_hard_stop_locked).toBe(true);

    const fxClr = makeParityRepo("feat/t27-hydrate-clear-legacy");
    spawnSync("git", ["remote", "add", "origin", "https://github.com/example/t27-clr.git"], { cwd: fxClr.repoDir, encoding: "utf8", timeout: 10_000 });
    const cl1 = fxClr.commitFile("cl.ts", "export const cl = 1;\n", "cl1");
    const fakeBin2 = path.join(fxClr.root, "fake-bin2");
    fs.mkdirSync(fakeBin2, { recursive: true });
    const attJsonPath = path.join(fakeBin2, "gh-out.json");
    fs.writeFileSync(path.join(fakeBin2, "gh"), "#!/usr/bin/env bash\ncat " + JSON.stringify(attJsonPath) + "\n", { mode: 0o755 });
    for (const [reason, locked] of [["stop_risk_escalation", undefined], ["PR_ROUND_CAP", undefined], [undefined, undefined], ["owner hold", true]] as const) {
      branchRounds.recordExternalPrHistory(fxClr.repoDir, fxClr.env, { hasStopLock: true });
      expect(fxClr.readSummary().external_prior_stop_locked).toBe(true);
      fs.writeFileSync(attJsonPath, JSON.stringify([{
        number: 78, state: "OPEN",
        body: ["## Summary", "", "Attempt stop.", "", "```gstack-receipt-runs", JSON.stringify({ head: cl1.head, tree: cl1.tree, run: "run-att", at: tNow, mark: "stop", reason, review_loop: { passes: 2, blocking_found: 1, deferred: 0, rounds: 2 } }), "```"].join("\n"),
      }]));
      const hydClr = branchRounds.hydrateExternalPrHistory(fxClr.repoDir, "main", { ...fxClr.env, PATH: fakeBin2 + ":" + (process.env.PATH ?? "") });
      expect(hydClr.summary?.external_prior_stop_locked, reason).toBe(locked);
      expect(JSON.parse(fs.readFileSync(hydClr.summary!.file, "utf8")).external_prior_stop_locked, reason).toBe(locked);
    }

    // 8. cmdStop canonical machine reason -> NOT explicit_human_stop; auto-inherited manifest path scrubbed on public repo; real cmdCarry CLI exits 3 on permanent stop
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

    // 9. Only the last unfinished round keeps counting time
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
  }, 60_000);

  test("T28: abandoned rounds count bounded time while live ones reach the user's limit, and a soft stop never becomes a hard one", () => {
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
    expect(checkSpendCeilings(fxOrph.env, fxOrph.readSummary(), [], nowMs)).toBeNull();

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
    expect(checkSpendCeilings(fxOrph.env, fxOrph.readSummary(), [], nowMs)).toBeNull();
    const limit24 = { ...fxOrph.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "24" };
    expect(checkSpendCeilings(limit24, fxOrph.readSummary(), [], nowMs)).toContain("reached ceiling (24h)");

    // Unfinalized tail judgedClean round awaiting Step 11: reconcileRounds keeps completed_at unset (preserving Step-11 manifest finality) while computeActiveReviewSeconds STILL accrues [started_at, nowMs]
    const jcDir = path.join(fxOrph.root, "judged-clean-pass");
    fs.mkdirSync(jcDir, { recursive: true });
    const jcLedger = path.join(jcDir, "review-ledger.jsonl");
    const jcMerged = path.join(jcDir, "merged.jsonl");
    fs.writeFileSync(path.join(jcDir, "pass-manifest.json"), JSON.stringify({ readers: [{ role: "red-team", stage: "red-team", state: "collected" }] }));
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
    fs.writeFileSync(path.join(failDir, "pass-manifest.json"), JSON.stringify({ readers: [{ role: "red-team", stage: "red-team", state: "failed", state_at: new Date(nowMs - 15 * 60_000).toISOString() }] }));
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
    expect(checkSpendCeilings(fxOrph.env, fxOrph.readSummary(), [], nowMs)).toBeNull();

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
    expect(checkSpendCeilings(fxOrph.env, fxOrph.readSummary(), [], nowMs)).toBeNull();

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
    expect(checkSpendCeilings(fxOrph.env, fxOrph.readSummary(), [], nowMs)).toBeNull();
    expect(checkSpendCeilings(limit24, fxOrph.readSummary(), [], nowMs)).toContain("reached ceiling (24h)");

    // Explicit human stop still keeps full blocking authority even on clean non-tail orphan ledger
    fs.writeFileSync(fxOrph.ledgerPath(), JSON.stringify({
      v: 1, branch: fxOrph.branch, slug: fxOrph.slug, updated_at: tNowIso,
      rounds: crashedWithTsRecords,
      stops: [{ at: tNowIso, run: "human-1", head: or2.head, tree: or2.tree, rounds: 2, reason: "Human stop: architecture rejected", explicit_human_stop: true, unresolved_blockers: [], evidence_paths: [], source: "stop" }],
    }, null, 2) + "\n");
    const humanGuard = branchRounds.evaluateDispatchGate(fxOrph.repoDir, fxOrph.env, { base: "main", kind: "pass", nextStep: "full" });
    expect(humanGuard?.allowed).toBe(false);
    expect(humanGuard?.reason).toContain("stop_retroactive_unlock_forbidden");

    // (c) A count stop, saved or in the PR body without a reason, does not refuse the next round; a saved PR stop lock does, and never becomes a hard one
    const fxSoft = makeParityRepo("feat/t28-soft-stop");
    const sf1 = fxSoft.commitFile("sf.ts", "export const sf = 1;\n", "sf1");
    branchRounds.recordBranchStop(fxSoft.repoDir, fxSoft.env, {
      run: "bare-soft-1", head: sf1.head, tree: sf1.tree, passes: 2, unresolvedBlockers: [], reason: "PR_ROUND_CAP",
    });
    const sf2 = fxSoft.commitFile("sf.ts", "export const sf = 2;\n", "sf2");
    const barePrBody = ["```gstack-receipt-runs", JSON.stringify({ head: sf1.head, tree: sf1.tree, run: "pr-soft-1", at: t60sAgo, mark: "stop", review_loop: { passes: 2, blocking_found: 0, deferred: 0, rounds: 2 } }), "```"].join("\n");
    for (const prBody of [undefined, barePrBody]) {
      const softGate = branchRounds.evaluateDispatchGate(fxSoft.repoDir, fxSoft.env, { base: "main", kind: "plan", nextStep: "full", prBody });
      expect(softGate?.allowed, softGate?.reason).toBe(true);
    }
    const unlocked = fs.readFileSync(fxSoft.ledgerPath(), "utf8");
    fs.writeFileSync(fxSoft.ledgerPath(), JSON.stringify({ ...JSON.parse(unlocked), external_prior_stop_locked: true, external_prior_hard_stop_locked: false }));
    const prRefused = branchRounds.recordDispatchedRound(fxSoft.repoDir, fxSoft.env, {
      out: path.join(fxSoft.root, "p3-ref"), passId: "p3", ledger: path.join(fxSoft.root, "p3-ref/review-ledger.jsonl"), merged: path.join(fxSoft.root, "p3-ref/merged.jsonl"), base: "main",
    });
    expect(prRefused.ok).toBe(false);
    expect(prRefused.gate.softStopOnly).toBe(true);
    expect(fxSoft.readLedger().stops.some((s) => isHardPermanentStopLock(s))).toBe(false);
    fs.writeFileSync(fxSoft.ledgerPath(), unlocked);

    // A person's stop refuses
    branchRounds.recordBranchStop(fxSoft.repoDir, fxSoft.env, {
      run: "hard-human-1", head: sf2.head, tree: sf2.tree, passes: 2, unresolvedBlockers: [], reason: "Human stop: architecture rejected", explicitHumanStop: true,
    });
    const refusedHard = branchRounds.recordDispatchedRound(fxSoft.repoDir, fxSoft.env, {
      out: path.join(fxSoft.root, "p4-refused"), passId: "p4", ledger: path.join(fxSoft.root, "p4-refused/review-ledger.jsonl"), merged: path.join(fxSoft.root, "p4-refused/merged.jsonl"), base: "main",
    });
    expect(refusedHard.ok).toBe(false);
    expect(refusedHard.gate.reason).toContain("stop_retroactive_unlock_forbidden");

    // (d) A dirty-tree or unreadable-history stop is a passing refusal, never a count stop
    const fxGate = makeParityRepo("feat/t28-cmdstop-reversible-gating");
    const gt1 = fxGate.commitFile("gt.ts", "export const gt = 1;\n", "gt1");
    fxGate.appendReviewRow(mkVerifiedRow({ pass: 1, head: gt1.head, tree: gt1.tree, ts: tNowIso, status: "issues_found", findings: [{ root_cause_id: "gt.ts:1:bug", severity: "high", blocking: true, action: "open", path: "gt.ts", line: 1, summary: "bug", evidence: { reproducer_type: "test_case", reference: "test/gt.ts", revision_sha: gt1.head } }] }));
    const gtBody = path.join(fxGate.root, "gt-pr.md");
    const runCmdStop = (runId: string, extraArgs: string[]) => {
      fs.writeFileSync(gtBody, "## Summary\n\nT28 cmdStop gating.\n");
      const res = spawnSync(
        "bun",
        [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", gtBody, "--run", runId, "--since", new Date(nowMs - 60_000).toISOString(), ...extraArgs],
        { cwd: fxGate.repoDir, env: fxGate.env, encoding: "utf8", timeout: 30_000 },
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

    // (e) sanitizeStopReason Windows single-backslash + forward-slash + /root/ redaction aligned with HOME_PATH / publicReceiptLeaks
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

    // (f) resolveRoundLastActivityMs: post-boundary clamping (<= nowMs), symlink rejection, out-of-range/future rejection, last_activity_at, sweeps, custom manifest.ledger & containment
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

    // (g) gstack-ship-receipt stop after a count stop does not make it a hard one
    const fxSoftStop = makeParityRepo("feat/t28-cmdstop-after-soft-refusal");
    const ss1 = fxSoftStop.commitFile("ss.ts", "export const ss = 1;\n", "ss1");
    const ss2 = fxSoftStop.commitFile("ss.ts", "export const ss = 2;\n", "ss2");
    fxSoftStop.writeRoundsLedger([
      { id: "r1", round_kind: "full", source: "dispatch", head: ss1.head, tree: ss1.tree, wtree: ss1.tree, started_at: new Date(nowMs - 120_000).toISOString(), completed_at: new Date(nowMs - 90_000).toISOString(), status: "issues_found", blocking_open: ["ss.ts:1:bug"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: ss1.head, tree: ss1.tree, wtree: ss1.tree, started_at: new Date(nowMs - 80_000).toISOString(), completed_at: new Date(nowMs - 60_000).toISOString(), status: "issues_found", blocking_open: ["ss.ts:1:bug"], evidence_paths: [] },
    ], [{ at: new Date(nowMs - 55_000).toISOString(), head: ss1.head, tree: ss1.tree, rounds: 2, reason: "PR_ROUND_CAP", unresolved_blockers: ["ss.ts:1:bug"], evidence_paths: [], source: "stop" }]);
    fxSoftStop.appendReviewRow(mkVerifiedRow({ pass: 2, head: ss2.head, tree: ss2.tree, ts: tNowIso, status: "issues_found", findings: [{ root_cause_id: "ss.ts:1:bug", severity: "high", blocking: true, action: "open", path: "ss.ts", line: 1, summary: "bug", evidence: { reproducer_type: "test_case", reference: "test/ss.ts", revision_sha: ss2.head } }] }));
    const ssBody = path.join(fxSoftStop.root, "ss-pr.md");
    fs.writeFileSync(ssBody, "## Summary\n\nSoft stop cmdStop test.\n");
    const ssCmd = spawnSync("bun", [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--body", ssBody, "--run", "ss-stop-1", "--since", new Date(nowMs - 60_000).toISOString()], { cwd: fxSoftStop.repoDir, env: fxSoftStop.env, encoding: "utf8", timeout: 30_000 });
    expect(ssCmd.status, String(ssCmd.stdout) + String(ssCmd.stderr)).toBe(0);
    expect(fxSoftStop.readLedger().stops.some((s) => isHardPermanentStopLock(s))).toBe(false);

    // (h) After a count stop, a clean review of the fix commit lets its voices start
    const fxVoiceRo = makeParityRepo("feat/t28-soft-refusal-step11-voices");
    const vr1 = fxVoiceRo.commitFile("vr.ts", "export const vr = 1;\n", "vr1");
    const vr2 = fxVoiceRo.commitFile("vr.ts", "export const vr = 2;\n", "vr2");
    fxVoiceRo.writeRoundsLedger([
      { id: "r1", round_kind: "full", source: "dispatch", head: vr1.head, tree: vr1.tree, wtree: vr1.tree, started_at: new Date(nowMs - 120_000).toISOString(), completed_at: new Date(nowMs - 90_000).toISOString(), status: "issues_found", blocking_open: ["vr.ts:1:bug"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: vr1.head, tree: vr1.tree, wtree: vr1.tree, started_at: new Date(nowMs - 80_000).toISOString(), completed_at: new Date(nowMs - 60_000).toISOString(), status: "issues_found", blocking_open: ["vr.ts:1:bug"], evidence_paths: [] },
    ], [{ at: new Date(nowMs - 55_000).toISOString(), head: vr1.head, tree: vr1.tree, rounds: 2, reason: "PR_ROUND_CAP", unresolved_blockers: ["vr.ts:1:bug"], evidence_paths: [], source: "stop" }]);
    const vrOut = path.join(fxVoiceRo.root, "p3-ro");
    fs.mkdirSync(vrOut, { recursive: true });
    const vrDisp = branchRounds.recordDispatchedRound(fxVoiceRo.repoDir, fxVoiceRo.env, {
      out: vrOut, passId: "p3", ledger: path.join(vrOut, "review-ledger.jsonl"), merged: path.join(vrOut, "merged.jsonl"), base: "main", nextStep: "full",
    });
    expect(vrDisp.ok, vrDisp.gate.reason).toBe(true);
    fs.writeFileSync(path.join(vrOut, "pass-manifest.json"), JSON.stringify({
      version: 1, pass: "p3", out: vrOut, ledger: path.join(vrOut, "review-ledger.jsonl"), merged: path.join(vrOut, "merged.jsonl"),
      base: "main",
      readers: [
        { reader: "red-team", stage: "red-team", state: "collected", role: "red-team" },
        { reader: "outside-voice", stage: "voices", state: "planned", role: "outside-voice" },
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

    // (i) Retrying an incomplete pass counts the failed attempt's time against the user's limit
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
      { id: "r3", round_kind: "full", source: "dispatch", pass_id: "p3", out: r3FailDir, ledger: path.join(r3FailDir, "review-ledger.jsonl"), head: rc3.head, tree: rc3.tree, wtree: rc3.tree, started_at: r3StartIso, status: "in_progress", blocking_open: [], evidence_paths: [] },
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
      { id: "r3", round_kind: "full", source: "dispatch", pass_id: "p3", out: r3ShortDir, ledger: path.join(r3ShortDir, "review-ledger.jsonl"), head: rc3.head, tree: rc3.tree, wtree: rc3.tree, started_at: r3StartIso, status: "in_progress", blocking_open: [], evidence_paths: [] },
    ], []);
    const retAllowed = branchRounds.evaluateDispatchGate(fxRet.repoDir, fxRet.env, { base: "main", kind: "pass", nextStep: "full" });
    expect(retAllowed?.allowed, retAllowed?.reason).toBe(true);
    expect(retAllowed?.mode).toBe("retry-incomplete");

    // (j) Resuming a failed manifest checks the user's time limit too
    const fxMf = makeParityRepo("feat/t28-manifest-gate-retryable-elapsed");
    const mf1 = fxMf.commitFile("mf.ts", "export const mf = 1;\n", "mf1");
    const mfDir = path.join(fxMf.root, "p3-mf-fail");
    fs.mkdirSync(mfDir, { recursive: true });
    const mfPath = path.join(mfDir, "pass-manifest.json");
    fs.writeFileSync(mfPath, JSON.stringify({
      version: 1, pass: "p3", out: mfDir, ledger: path.join(mfDir, "review-ledger.jsonl"),
      bound_head: mf1.head, bound_tree: mf1.tree,
      readers: [{ reader: "specialist-batched", stage: "specialists", state: "failed", state_at: new Date(nowMs - 10_000).toISOString() }],
    }));
    fs.mkdirSync(path.dirname(fxMf.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxMf.ledgerPath(), JSON.stringify({
      v: 1, branch: fxMf.branch, slug: fxMf.slug, updated_at: tNowIso,
      external_prior_rounds: 2, external_prior_full: 2,
      rounds: [
        { id: "r3-mf", round_kind: "full", source: "dispatch", pass_id: "p3", out: mfDir, ledger: path.join(mfDir, "review-ledger.jsonl"), head: mf1.head, tree: mf1.tree, wtree: mf1.tree, started_at: new Date(nowMs - 25 * 3600_000).toISOString(), status: "in_progress", blocking_open: [], evidence_paths: [] },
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

    // (k) A stop before the PR exists keeps a saved soft PR lock soft
    const fxExt = makeParityRepo("feat/t28-pre-pr-cmdstop-external-soft-lock");
    const ex1 = fxExt.commitFile("ex.ts", "export const ex = 1;\n", "ex1");
    fs.mkdirSync(path.dirname(fxExt.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxExt.ledgerPath(), JSON.stringify({
      v: 1, branch: fxExt.branch, slug: fxExt.slug, updated_at: tNowIso,
      external_prior_rounds: 2, external_prior_full: 2,
      external_prior_stop_locked: true, external_prior_hard_stop_locked: false,
      rounds: [],
      stops: [{ at: new Date(nowMs - 30_000).toISOString(), head: ex1.head, tree: ex1.tree, rounds: 2, reason: "PR_ROUND_CAP: prior PR stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)", unresolved_blockers: [], evidence_paths: [], source: "cap-refusal", soft_stop_refusal: true }],
    }, null, 2));
    fxExt.appendReviewRow(mkVerifiedRow({ pass: 1, head: ex1.head, tree: ex1.tree, ts: tNowIso, status: "issues_found", findings: [{ root_cause_id: "ex.ts:1:bug", severity: "high", blocking: true, action: "open", path: "ex.ts", line: 1, summary: "bug", evidence: { reproducer_type: "test_case", reference: "test/ex.ts", revision_sha: ex1.head } }] }));
    const exRunFile = path.join(fxExt.repoDir, ".git", "gstack-ship-run");
    fs.writeFileSync(exRunFile, JSON.stringify({ v: 1, run: "ex-prepr-1", state: "open", head: ex1.head, started_at: tNowIso, beat_at: tNowIso }) + "\n");
    const exCmd = spawnSync("bun", [...bunIsolationArgs(), RECEIPT_BIN, "stop", "--run", "ex-prepr-1", "--since", new Date(nowMs - 60_000).toISOString(), "--reason", "working_tree_dirty"], { cwd: fxExt.repoDir, env: fxExt.env, encoding: "utf8", timeout: 30_000 });
    expect(exCmd.status, String(exCmd.stdout) + String(exCmd.stderr)).toBe(0);
    const exLastStop = fxExt.readLedger().stops.at(-1)!;
    expect(exLastStop.transient_refusal).toBeUndefined();
    expect(exLastStop.reversible_opt_out).toBeUndefined();
    expect(exLastStop.reason).toBe("PR_ROUND_CAP");
    expect(isHardPermanentStopLock(exLastStop)).toBe(false);

    // (l) Clearing a saved soft PR lock also drops the refusals that only repeated it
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
        { at: new Date(nowMs - 55_000).toISOString(), head: pr2.head, tree: pr2.tree, rounds: 2, reason: "PR_ROUND_CAP: branch=feat/x reached the 2-round review cap (2/2)", unresolved_blockers: ["pr.ts:2:b2"], evidence_paths: [], source: "cap-refusal", reversible_opt_out: true },
        { at: new Date(nowMs - 30_000).toISOString(), head: pr2.head, tree: pr2.tree, rounds: 2, reason: "PR_ROUND_CAP: prior PR stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)", unresolved_blockers: ["pr.ts:2:b2"], evidence_paths: [], source: "cap-refusal", soft_stop_refusal: true },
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
    // A soft lock clears when a trend stop in the branch's PR records explains it; a hard one, or a damaged record in any of its PRs, keeps it
    const trend = "convergence stopped (stop_captain_rescope: closures_not_greater_than_new)";
    const runsOf = (reason: string) => prHydBody.replace('"mark":"stop"', `"mark":"stop","reason":${JSON.stringify(reason)}`);
    const damaged = runsOf(trend).replace(/\n```\s*$/, `\n{"head":"${"a".repeat(40)}","mark":"stop","explicit_human_stop":true,"reason":"hold until Monday"\n\`\`\`\n`);
    expect(damaged).toContain("hold until Monday");
    const other = runsOf(trend).replace('"run":"leg-pr"', '"run":"other-pr"');
    const cases: [string[], boolean, boolean][] = [
      [[runsOf(trend)], false, true], [[runsOf(trend)], true, false], [[damaged], false, false], [[runsOf(`${trend}; hold until Monday`)], false, false],
      [[runsOf(trend), other], false, true], [[other, damaged], false, false], [[damaged, other], false, false], [[runsOf(trend), other.replace(/\n```\s*$/, "\n")], false, false],
    ];
    for (const [bodies, hard, cleared] of cases) {
      fs.writeFileSync(prSumBefore.file, JSON.stringify({ ...prunedLedger, external_prior_stop_locked: true, external_prior_hard_stop_locked: hard }));
      fs.writeFileSync(prJsonPath, JSON.stringify(bodies.map((body, i) => ({ number: 88 - i, state: "OPEN", body }))));
      branchRounds.hydrateExternalPrHistory(fxPrune.repoDir, "main", { ...fxPrune.env, PATH: prFakeBin + ":" + (process.env.PATH ?? "") });
      expect(JSON.parse(fs.readFileSync(prSumBefore.file, "utf8")).external_prior_stop_locked, `${hard} ${bodies.map(b => b.slice(-200)).join(" | ")}`).toBe(cleared ? undefined : true);
    }

    // (m) earliestRecordStartMs honors earlier superseded_attempts[].started_at under raw wall-clock caps & ignores invalid timestamps
    const t3hAgo = new Date(nowMs - 3 * 3600_000).toISOString();
    const t10mAgo = new Date(nowMs - 10 * 60_000).toISOString();
    const supRec = {
      head: "1".repeat(40), tree: "a".repeat(40), started_at: t10mAgo, status: "in_progress" as const,
      superseded_attempts: [{ started_at: t3hAgo, at: t10mAgo, reason: "incomplete_retry" }, { started_at: "not-a-date", at: t10mAgo, reason: "incomplete_retry" }],
    };
    expect(earliestRecordStartMs([supRec], nowMs)).toBe(Date.parse(t3hAgo));
    const raw2h = checkSpendCeilings({ ...fxMf.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "2" }, { ...fxMf.readSummary(), records: [supRec as any] }, [], nowMs);
    expect(raw2h).toContain("reached ceiling (2h)");
  }, 90_000);
});


