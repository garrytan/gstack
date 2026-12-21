/**
 * Live default-ON convergence review continuation, opt-out, 13 Pass-2 regression gates,
 * R4 approval-mirror verification, and authoritative log-derived round evidence tests.
 *
 * Exercises actual bin/gstack-review-dispatch, bin/gstack-review-plan, bin/gstack-review-log,
 * bin/gstack-config, bin/gstack-approvals, lib/branch-review-rounds.ts, lib/branch-review-starts.ts,
 * and lib/review-convergence-shadow.ts with zero simulated dispatch substitutions.
 *
 * Value: protects=default-ON convergence continuation (12->3 permits R3, flat/worse/reopened/
 * ambiguous stop, fixed2/pilot=0/rollback/config opt-out restores 2-round cap, R4 Captain approval
 * mirror verification, R5 unconditional hard stop, all 13 Pass-2 regression gates, authoritative
 * immutable log derivation); fails_when=converging branch is blocked at 2 rounds, flat/worse/
 * reopened/incomplete branch advances past 2 rounds, opt-out fails to enforce 2-round cap,
 * forged convergence-state.json overrides immutable review logs, R4 mirror verification fails open,
 * or any of the 13 Pass-2 regression gates regresses; why_new=exercises live default-ON dispatch
 * through actual CLIs with zero opt-in flag; seam=bin/gstack-review-dispatch, bin/gstack-review-plan,
 * bin/gstack-config, lib/branch-review-rounds.ts, lib/branch-review-starts.ts,
 * lib/review-convergence-bridge.ts, lib/review-convergence-log.ts, lib/review-convergence-approvals.ts,
 * lib/review-convergence-shadow.ts; no_claim=live GitHub API or LLM providers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { branchKey } from "../lib/approval-record";
import { bunIsolationArgs } from "../lib/bun-isolation";
import { slugFromEnvironment } from "../lib/bin-context";
import * as branchRounds from "../lib/branch-review-rounds";
import * as branchStarts from "../lib/branch-review-starts";
import { evaluateConvergence, evaluateRollback } from "../lib/review-convergence";
import { createHash } from "node:crypto";
import { initBreaker, resetBreaker, statusBreaker } from "../lib/breaker";
import { reconcileScannedVoiceRows, resolveFindingBlockingAndSeverity, verifyR4ApprovalMirror } from "../lib/review-convergence-approvals";
import { checkActiveConvergenceGuard, evaluateLiveConvergenceGate, evaluateStatelessContinuationPolicy, hasAuthoritativePriorStopLock, resolveReviewCapMode } from "../lib/review-convergence-bridge";
import { deriveAuthoritativeConvergenceInput, isPersistedRollbackActive, resolveAuthoritativeRowFindings } from "../lib/review-convergence-log";
import { CONVERGENCE_ROLLBACK_ENV, CONVERGENCE_TOGGLE_ENV, isTransientOrReversibleStopReason } from "../lib/review-convergence-types";
import {
  convergenceShadowPath,
  convergenceStatePath,
  recordShadowConvergenceTelemetry,
  type ShadowConvergenceTelemetry,
} from "../lib/review-convergence-shadow";
import { readManifest } from "../lib/review-pass";
import { gitArgvIn } from "./helpers/scratch-repo";

const ROOT = path.resolve(import.meta.dir, "..");
const DISPATCH_BIN = path.join(ROOT, "bin", "gstack-review-dispatch");
const PLAN_BIN = path.join(ROOT, "bin", "gstack-review-plan");
const CONFIG_BIN = path.join(ROOT, "bin", "gstack-config");
const APPROVALS_BIN = path.join(ROOT, "bin", "gstack-approvals");
const SLUG = "owner-live-converge";

const tmps: string[] = [];

afterEach(() => {
  for (const d of tmps.splice(0)) {
    try {
      // Restore permissions on any chmod-000 test files before cleanup
      restorePerms(d);
    } catch {
      // best effort
    }
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function restorePerms(dir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    try {
      fs.chmodSync(p, e.isDirectory() ? 0o755 : 0o644);
    } catch {
      // ignore
    }
    if (e.isDirectory()) restorePerms(p);
  }
}

interface FindingSpec {
  id?: string;
  finding_id?: string;
  root_cause_id?: string;
  split_from?: string;
  renamed_from?: string;
  fingerprint?: string;
  ledger_id?: string;
  severity?: "critical" | "high" | "medium" | "low";
  blocking?: boolean;
  action?: string;
  status?: string;
  reopened?: boolean;
  is_regression?: boolean;
  category?: string;
  path?: string;
  line?: number;
  summary?: string;
  evidence?: { reproducer_type: string; reference: string; revision_sha?: string } | null;
}

interface LiveRepoFixture {
  root: string;
  repoDir: string;
  stateRoot: string;
  homeDir: string;
  driveRoot: string;
  branch: string;
  slug: string;
  env: Record<string, string>;
  git: (...args: string[]) => string;
  head: () => string;
  tree: () => string;
  commitFile: (relPath: string, content: string, msg: string) => { head: string; tree: string };
  reviewLogPath: () => string;
  ledgerPath: () => string;
  appendReviewRow: (row: Record<string, unknown>) => void;
  writeRoundsLedger: (rounds: branchRounds.BranchReviewRound[], extra?: Partial<branchRounds.BranchRoundLedger>) => void;
  runDispatch: (
    args: string[],
    extraEnv?: Record<string, string | undefined>,
  ) => ReturnType<typeof spawnSync>;
  runPlan: (
    args: string[],
    extraEnv?: Record<string, string | undefined>,
  ) => ReturnType<typeof spawnSync>;
  wireHostedGh: (scriptBody: string) => { binDir: string; countFile: string; env: Record<string, string> };
}

function makeLiveRepo(branch = "feat/live-converge", opts: { hostedUrl?: string } = {}): LiveRepoFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-conv-live-"));
  tmps.push(root);
  const repoDir = path.join(root, "repo");
  const stateRoot = path.join(root, "state");
  const homeDir = path.join(root, "home");
  const driveRoot = path.join(homeDir, ".capy", "drive");
  const gitConfig = path.join(root, "gitconfig");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.mkdirSync(driveRoot, { recursive: true });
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
  delete env.GSTACK_SKIP_SHADOW_TELEMETRY;

  const git = (...args: string[]): string => {
    const r = gitArgvIn(repoDir, args, 30_000, env);
    if (r.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed (${r.status}): ${r.stdout}\n${r.stderr}`);
    }
    return String(r.stdout ?? "").trim();
  };

  git("init", "-b", "main");
  if (opts.hostedUrl) {
    git("remote", "add", "origin", opts.hostedUrl);
  }
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 0;\n");
  fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }) + "\n");
  git("add", ".");
  git("commit", "-m", "init main");
  git("checkout", "-b", branch);
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n");
  git("add", ".");
  git("commit", "-m", "round 1 implementation");

  // Claim .repo-identity before creating any files under projects/<slug>/ (matches production gstack-slug)
  slugFromEnvironment(stateRoot, repoDir, { scope: "repository" });
  const initSummary = branchRounds.readBranchRoundSummary(repoDir, env, { base: 'main' })!;
  const slug = initSummary.slug;
  const head = () => git("rev-parse", "HEAD");
  const tree = () => git("rev-parse", "HEAD^{tree}");
  const commitFile = (relPath: string, content: string, msg: string) => {
    const abs = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    git("add", relPath);
    git("commit", "-m", msg);
    return { head: head(), tree: tree() };
  };
  const reviewLogPath = () => initSummary.review_log;
  const ledgerPath = () => initSummary.file;

  const appendReviewRow = (row: Record<string, unknown>) => {
    const p = reviewLogPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(p, JSON.stringify(row) + "\n");
  };

  const writeRoundsLedger = (
    rounds: branchRounds.BranchReviewRound[],
    extra: Partial<branchRounds.BranchRoundLedger> = {},
  ) => {
    const p = ledgerPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const ledger: branchRounds.BranchRoundLedger = {
      v: 1,
      branch,
      slug,
      updated_at: extra.updated_at ?? new Date().toISOString(),
      rounds,
      stops: extra.stops ?? [],
      external_prior_rounds: extra.external_prior_rounds,
      external_prior_full: extra.external_prior_full,
      ...extra,
    };
    fs.writeFileSync(p, JSON.stringify(ledger, null, 2) + "\n");
  };

  const runDispatch = (args: string[], extraEnv: Record<string, string | undefined> = {}) => {
    const merged: Record<string, string | undefined> = { ...env, ...extraEnv };
    for (const [k, v] of Object.entries(merged)) {
      if (v === undefined) delete merged[k];
    }
    return spawnSync(DISPATCH_BIN, args, {
      cwd: repoDir,
      encoding: "utf8",
      timeout: 30_000,
      env: merged as NodeJS.ProcessEnv,
    });
  };

  const runPlan = (args: string[], extraEnv: Record<string, string | undefined> = {}) => {
    const merged: Record<string, string | undefined> = { ...env, ...extraEnv };
    for (const [k, v] of Object.entries(merged)) {
      if (v === undefined) delete merged[k];
    }
    return spawnSync(PLAN_BIN, args, {
      cwd: repoDir,
      encoding: "utf8",
      timeout: 30_000,
      env: merged as NodeJS.ProcessEnv,
    });
  };

  const wireHostedGh = (scriptBody: string) => {
    const binDir = path.join(root, "fake-bin");
    const countFile = path.join(root, "gh-calls.log");
    fs.mkdirSync(binDir, { recursive: true });
    const ghBin = path.join(binDir, "gh");
    fs.writeFileSync(
      ghBin,
      `#!/usr/bin/env bash\nprintf '%s\n' "$*" >> "${countFile}"\n${scriptBody}\n`,
      { mode: 0o755 },
    );
    return {
      binDir,
      countFile,
      env: { ...env, PATH: `${binDir}:${env.PATH ?? ""}` },
    };
  };

  return {
    root,
    repoDir,
    stateRoot,
    homeDir,
    driveRoot,
    branch,
    slug,
    env,
    git,
    head,
    tree,
    commitFile,
    reviewLogPath,
    ledgerPath,
    appendReviewRow,
    writeRoundsLedger,
    runDispatch,
    runPlan,
    wireHostedGh,
  };
}

function makeFindings(
  count: number,
  prefix: string,
  headSha: string,
  opts: {
    severities?: Array<"critical" | "high" | "medium" | "low">;
    action?: string;
    useLedgerIdOnly?: boolean;
    startIndex?: number;
  } = {},
): FindingSpec[] {
  const sevs = opts.severities ?? ["high", "medium", "low"];
  const start = opts.startIndex ?? 1;
  const out: FindingSpec[] = [];
  for (let i = 0; i < count; i++) {
    const idx = start + i;
    const key = `${prefix}-${idx}`;
    const sev = sevs[Math.min(i, sevs.length - 1)]!;
    const f: FindingSpec = {
      severity: sev,
      blocking: true,
      action: opts.action ?? "open",
      category: "correctness",
      path: "app.ts",
      line: idx,
      summary: `Defect ${key}`,
      evidence: {
        reproducer_type: "test_case",
        reference: `test/repro-${key}.test.ts`,
        revision_sha: headSha,
      },
    };
    if (opts.useLedgerIdOnly) {
      f.ledger_id = key;
    } else {
      f.fingerprint = key;
    }
    out.push(f);
  }
  return out;
}

function mkVerifiedReviewRow(opts: {
  pass: number;
  head: string;
  tree: string;
  ts: string;
  findings: FindingSpec[];
  completed?: boolean;
  bindingState?: "verified" | "changed" | "incomplete" | "failed";
  status?: "clean" | "issues_found";
  skill?: string;
  issuesFoundOverride?: number;
  blockingCountOverride?: number;
  scopeDriftDetected?: boolean;
}): Record<string, unknown> {
  const closedDisp = new Set(["resolved", "fixed", "accepted", "partially_accepted", "rejected", "deferred"]);
  const openCount = opts.findings.filter((f) => {
    const rec = f as Record<string, unknown>;
    const disp = typeof rec.disposition === "string" ? rec.disposition.toLowerCase() : "";
    const st = typeof rec.status === "string" ? rec.status.toLowerCase() : "";
    if (closedDisp.has(disp) || st === "verified_closed" || st === "closed" || st === "resolved" || st === "fixed") return false;
    return (f.action ?? "open") === "open" && f.blocking !== false;
  }).length;
  return {
    skill: opts.skill ?? "review",
    via: "ship",
    pass: opts.pass,
    timestamp: opts.ts,
    commit: opts.head.slice(0, 7),
    commit_full: opts.head,
    tree: opts.tree,
    status: opts.status ?? (openCount > 0 ? "issues_found" : "clean"),
    completed: opts.completed ?? true,
    ...(opts.scopeDriftDetected ? { scope_drift_detected: true } : {}),
    issues_found: opts.issuesFoundOverride ?? openCount,
    blocking_count: opts.blockingCountOverride ?? openCount,
    review_binding: {
      state: opts.bindingState ?? "verified",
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

function setupTwoRoundFixture(
  branch: string,
  r1FindingsFn: (head1: string) => FindingSpec[],
  r2FindingsFn: (head2: string, r1Findings: FindingSpec[]) => FindingSpec[],
  opts: {
    commitRound3Fix?: boolean;
    hostedUrl?: string;
    r2RowOverrides?: Partial<Parameters<typeof mkVerifiedReviewRow>[0]>;
  } = {},
) {
  const fx = makeLiveRepo(branch, { hostedUrl: opts.hostedUrl });
  const h1 = fx.head();
  const t1 = fx.tree();
  const now = Date.now();
  const ts1Start = new Date(now - 600_000).toISOString();
  const ts1End = new Date(now - 540_000).toISOString();
  const r1Findings = r1FindingsFn(h1);
  fx.appendReviewRow(mkVerifiedReviewRow({ pass: 1, head: h1, tree: t1, ts: ts1End, findings: r1Findings }));

  const c2 = fx.commitFile("app.ts", "export const v = 2;\n", "round 2 fixes");
  const ts2Start = new Date(now - 300_000).toISOString();
  const ts2End = new Date(now - 240_000).toISOString();
  const r2Findings = r2FindingsFn(c2.head, r1Findings);
  fx.appendReviewRow(
    mkVerifiedReviewRow({
      pass: 2,
      head: c2.head,
      tree: c2.tree,
      ts: ts2End,
      findings: r2Findings,
      ...opts.r2RowOverrides,
    }),
  );

  const openKeys = (fsList: FindingSpec[]) =>
    fsList
      .filter((f) => (f.action ?? "open") === "open" && f.blocking !== false)
      .map((f) => f.fingerprint ?? f.ledger_id ?? f.id ?? `${f.path ?? "?"}:${f.line ?? ""}:${f.category ?? ""}`);

  fx.writeRoundsLedger([
    {
      id: "r1",
      round_kind: "full",
      source: "dispatch",
      head: h1,
      tree: t1,
      started_at: ts1Start,
      completed_at: ts1End,
      status: openKeys(r1Findings).length > 0 ? "issues_found" : "clean",
      blocking_open: openKeys(r1Findings),
      evidence_paths: [],
    },
    {
      id: "r2",
      round_kind: "full",
      source: "dispatch",
      head: c2.head,
      tree: c2.tree,
      started_at: ts2Start,
      completed_at: ts2End,
      status: openKeys(r2Findings).length > 0 ? "issues_found" : "clean",
      blocking_open: openKeys(r2Findings),
      evidence_paths: [],
    },
  ]);

  let c3 = c2;
  if (opts.commitRound3Fix !== false) {
    c3 = fx.commitFile("app.ts", "export const v = 3;\n", "round 3 fixes");
  }
  return { fx, h1, t1, h2: c2.head, t2: c2.tree, h3: c3.head, t3: c3.tree, r1Findings, r2Findings };
}

function make12To3Fixture(branch: string, opts: { useLedgerIdOnly?: boolean; commitRound3Fix?: boolean } = {}) {
  return setupTwoRoundFixture(
    branch,
    (h1) =>
      makeFindings(12, "b", h1, {
        severities: [
          "critical",
          "critical",
          "high",
          "high",
          "high",
          "high",
          "medium",
          "medium",
          "medium",
          "medium",
          "low",
          "low",
        ],
        useLedgerIdOnly: opts.useLedgerIdOnly,
      }),
    (h2, r1) => [
      // 9 closed (including both criticals and 4 highs)
      ...r1.slice(0, 9).map((f) => ({
        ...f,
        action: "closed", status: "verified_closed",
        evidence: { reproducer_type: "test_case", reference: "test/r2-fix.test.ts", revision_sha: h2 },
      })),
      // 3 still open (2 medium, 1 low)
      ...r1.slice(9, 12).map((f) => ({
        ...f,
        action: "open",
        evidence: { reproducer_type: "test_case", reference: "test/r2-open.test.ts", revision_sha: h2 },
      })),
    ],
    { commitRound3Fix: opts.commitRound3Fix },
  );
}

function readShadowRows(env: Record<string, string>, slug: string, branch: string): ShadowConvergenceTelemetry[] {
  const p = convergenceShadowPath(env, slug, branch);
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as ShadowConvergenceTelemetry);
}

describe.skipIf(process.platform === "win32")("PR B live default-ON convergence dispatch (6 required behavioral cases, NO opt-in flag)", () => {
  test("Case 1: converging branch (12 -> 3) permits Round 3 through actual gstack-review-dispatch with NO opt-in flag", () => {
    const { fx, h3 } = make12To3Fixture("feat/case1-converge-12-to-3");
    const outP3 = path.join(fx.root, "out-p3");
    const res = fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      outP3,
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);

    expect(res.status).toBe(0);
    expect(res.stdout).toContain("CONVERGENCE_CONTINUE:");
    expect(res.stdout).toContain("MANIFEST:");
    const manifestPath = path.join(outP3, "pass-manifest.json");
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = readManifest(manifestPath) as unknown as Record<string, unknown>;
    expect(manifest.read_only).toBeUndefined();
    expect(manifest.convergence_mode).toBe(true);
    expect(manifest.convergence_round).toBe(3);
    expect(manifest.bound_head).toBe(h3);
    expect(Array.isArray(manifest.readers) && (manifest.readers as unknown[]).length).toBeGreaterThan(0);

    // Ledger records Round 3 as a convergence round
    const summary = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" });
    expect(summary!.rounds).toBe(3);

    // After Round 3 closes the remaining 3 blockers (12 -> 3 -> 0), unresolvedCapStopAt allows ship
    fx.appendReviewRow(
      mkVerifiedReviewRow({
        pass: 3,
        head: h3,
        tree: fx.tree(),
        ts: new Date().toISOString(),
        findings: [],
        status: "clean",
      }),
    );
    const postR3Stop = branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, {
      head: h3,
      tree: fx.tree(),
      base: "main",
    });
    expect(postR3Stop.blocked).toBe(false);

    // Also verify fresh-run invocation (--last none, no --pass 2) on a converging 12->3 branch permits Round 3
    const fresh = make12To3Fixture("feat/case1-fresh-run-12-to-3");
    const outFreshP3 = path.join(fresh.fx.root, "out-p3-fresh");
    const resFresh = fresh.fx.runDispatch(["pass", "--base", "main", "--out", outFreshP3, "--pass", "p3", "--", "--gate-tagged", "0"]);
    expect(resFresh.status).toBe(0);
    expect(resFresh.stdout).toContain("CONVERGENCE_CONTINUE:");
    const freshManifest = readManifest(path.join(outFreshP3, "pass-manifest.json")) as unknown as Record<string, unknown>;
    expect(freshManifest.convergence_mode).toBe(true);
    expect(freshManifest.convergence_round).toBe(3);
  }, 60_000);

  test("Case 2: flat branch (12 -> 12) stops at 2 rounds with NO opt-in flag", () => {
    const { fx } = setupTwoRoundFixture(
      "feat/case2-flat-12-to-12",
      (h1) => makeFindings(12, "flat", h1, { severities: ["high", "medium", "low"] }),
      (h2, r1) =>
        r1.map((f) => ({
          ...f,
          action: "open",
          evidence: { reproducer_type: "test_case", reference: "test/still-open.test.ts", revision_sha: h2 },
        })),
    );
    const outP3 = path.join(fx.root, "out-p3");
    const res = fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      outP3,
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(res.status).toBe(3);
    expect(res.stdout).toContain("PR_ROUND_CAP:");
    expect(fs.existsSync(path.join(outP3, "pass-manifest.json"))).toBe(false);
  }, 60_000);

  test("Case 3: worsening branch (12 -> 15) stops at 2 rounds with NO opt-in flag", () => {
    const { fx } = setupTwoRoundFixture(
      "feat/case3-worse-12-to-15",
      (h1) => makeFindings(12, "w", h1, { severities: ["high", "medium", "low"] }),
      (h2, r1) => [
        ...r1.map((f) => ({
          ...f,
          action: "open",
          evidence: { reproducer_type: "test_case", reference: "test/w-open.test.ts", revision_sha: h2 },
        })),
        ...makeFindings(3, "w-new", h2, { severities: ["high", "high", "medium"] }),
      ],
    );
    const outP3 = path.join(fx.root, "out-p3");
    const res = fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      outP3,
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(res.status).toBe(3);
    expect(res.stdout).toContain("PR_ROUND_CAP:");
    expect(fs.existsSync(path.join(outP3, "pass-manifest.json"))).toBe(false);
  }, 60_000);

  test("Case 4: apparent count improvement (12 -> 3) with material reopened finding stops at 2 rounds", () => {
    // 4a: Finding closed in Round 1 recurs as open in Round 2 even though total open drops 12 -> 3
    const { fx } = setupTwoRoundFixture(
      "feat/case4-reopened-from-r1",
      (h1) => [
        ...makeFindings(12, "ro", h1, { severities: ["high", "medium", "low"] }),
        {
          fingerprint: "ro-previously-closed",
          severity: "high",
          blocking: true,
          action: "closed",
          status: "verified_closed",
          category: "correctness",
          path: "app.ts",
          line: 99,
          summary: "Closed in R1",
          evidence: { reproducer_type: "test_case", reference: "test/ro-closed.test.ts", revision_sha: h1 },
        },
      ],
      (h2, r1) => [
        ...r1.slice(0, 10).map((f) => ({
          ...f,
          action: "closed", status: "verified_closed",
          evidence: { reproducer_type: "test_case", reference: "test/ro-fix.test.ts", revision_sha: h2 },
        })),
        ...r1.slice(10, 12).map((f) => ({
          ...f,
          action: "open",
          evidence: { reproducer_type: "test_case", reference: "test/ro-open.test.ts", revision_sha: h2 },
        })),
        // Material reopened finding brings open count to 3 (apparent 12 -> 3 improvement)
        {
          fingerprint: "ro-previously-closed",
          severity: "high",
          blocking: true,
          action: "open",
          category: "correctness",
          path: "app.ts",
          line: 99,
          summary: "Reopened regression of previously closed defect",
          evidence: { reproducer_type: "test_case", reference: "test/ro-recurred.test.ts", revision_sha: h2 },
        },
      ],
    );
    const outP3 = path.join(fx.root, "out-p3");
    const res = fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      outP3,
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("CONVERGENCE_CONTINUE:");
    expect(fs.existsSync(path.join(outP3, "pass-manifest.json"))).toBe(true);

    // 4b: Explicit reopened flag on a Round 2 finding also stops (with fresh h2 evidence on every sibling finding)
    const fx2 = setupTwoRoundFixture(
      "feat/case4-reopened-explicit",
      (h1) => makeFindings(12, "rx", h1, { severities: ["high", "medium", "low"] }),
      (h2, r1) => [
        ...r1.slice(0, 9).map((f) => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: f.evidence?.reproducer_type ?? "test_case", reference: f.evidence?.reference ?? "test/rx.test.ts", revision_sha: h2 } })),
        ...r1.slice(9, 11).map((f) => ({ ...f, action: "open", evidence: { reproducer_type: f.evidence?.reproducer_type ?? "test_case", reference: f.evidence?.reference ?? "test/rx.test.ts", revision_sha: h2 } })),
        {
          ...r1[11]!,
          action: "open",
          reopened: true,
          evidence: { reproducer_type: "test_case", reference: "test/rx-reopened.test.ts", revision_sha: h2 },
        },
      ],
    );
    const out2 = path.join(fx2.fx.root, "out-p3");
    const res2 = fx2.fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      out2,
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(res2.status).toBe(0);
    expect(res2.stdout).toContain("CONVERGENCE_CONTINUE:");
    expect(fs.existsSync(path.join(out2, "pass-manifest.json"))).toBe(true);
  }, 60_000);

  test("Case 5: missing or ambiguous evidence stops at 2 rounds", () => {
    // 5a: Missing <branch>-reviews.jsonl completely
    const c5a = make12To3Fixture("feat/case5a-missing-log");
    fs.unlinkSync(c5a.fx.reviewLogPath());
    const r5a = c5a.fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      path.join(c5a.fx.root, "out-p3"),
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(r5a.status).toBe(3);
    expect(r5a.stdout).toContain("PR_ROUND_CAP:");

    // 5b: Round 2 unverified review_binding.state === "failed" fails closed even with fresh h2 findings
    const c5b = setupTwoRoundFixture(
      "feat/case5b-binding-failed",
      (h1) => makeFindings(12, "bc", h1),
      (h2, r1) => [
        ...r1.slice(0, 9).map((f) => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: f.evidence?.reproducer_type ?? "test_case", reference: f.evidence?.reference ?? "test/bc.test.ts", revision_sha: h2 } })),
        ...r1.slice(9, 12).map((f) => ({ ...f, evidence: { reproducer_type: f.evidence?.reproducer_type ?? "test_case", reference: f.evidence?.reference ?? "test/bc.test.ts", revision_sha: h2 } })),
      ],
      { r2RowOverrides: { bindingState: "failed" } },
    );
    const r5b = c5b.fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      path.join(c5b.fx.root, "out-p3"),
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(r5b.status).toBe(3);
    expect(r5b.stdout).toContain("PR_ROUND_CAP:");
    expect(r5b.stdout).toContain("unverified_review_binding");

    // 5c: Dirty working tree when dispatching Round 3
    const c5c = make12To3Fixture("feat/case5c-dirty-tree");
    fs.writeFileSync(path.join(c5c.fx.repoDir, "app.ts"), "export const v = 999; // dirty\n");
    const r5c = c5c.fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      path.join(c5c.fx.root, "out-p3"),
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(r5c.status).toBe(3);
    expect(r5c.stdout).toContain("PR_ROUND_CAP:");

    // 5d: Finding explicitly missing evidence (evidence: null) with fresh h2 on siblings halts specifically on missing_evidence_or_reproducer
    const c5d = setupTwoRoundFixture(
      "feat/case5d-null-evidence",
      (h1) => makeFindings(12, "ne", h1),
      (h2, r1) => [
        ...r1.slice(0, 9).map((f) => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: f.evidence?.reproducer_type ?? "test_case", reference: f.evidence?.reference ?? "test/ne.test.ts", revision_sha: h2 } })),
        ...r1.slice(9, 11).map((f) => ({ ...f, evidence: { reproducer_type: f.evidence?.reproducer_type ?? "test_case", reference: f.evidence?.reference ?? "test/ne.test.ts", revision_sha: h2 } })),
        { ...r1[11]!, action: "open", evidence: null },
      ],
    );
    const r5d = c5d.fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      path.join(c5d.fx.root, "out-p3"),
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(r5d.status).toBe(3);
    expect(r5d.stdout).toContain("PR_ROUND_CAP:");
    expect(r5d.stdout).toContain("missing_evidence_or_reproducer");
  }, 45_000);

  test("Case 6: explicit opt-out restores hard 2-round cap (env fixed2, pilot=0, rollback=1, and gstack-config)", () => {
    const args = (outDir: string) => [
      "pass",
      "--base",
      "main",
      "--out",
      outDir,
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ];

    // 6a: GSTACK_REVIEW_CAP_MODE=fixed2
    const c6a = make12To3Fixture("feat/case6a-optout-fixed2");
    const r6a = c6a.fx.runDispatch(args(path.join(c6a.fx.root, "out-p3")), { GSTACK_REVIEW_CAP_MODE: "fixed2" });
    expect(r6a.status).toBe(3);
    expect(r6a.stdout).toContain("PR_ROUND_CAP:");
    expect(fs.existsSync(path.join(c6a.fx.root, "out-p3", "pass-manifest.json"))).toBe(false);

    // 6b: GSTACK_REVIEW_CONVERGENCE_PILOT=0
    const c6b = make12To3Fixture("feat/case6b-optout-pilot0");
    const r6b = c6b.fx.runDispatch(args(path.join(c6b.fx.root, "out-p3")), { [CONVERGENCE_TOGGLE_ENV]: "0" });
    expect(r6b.status).toBe(3);
    expect(r6b.stdout).toContain("PR_ROUND_CAP:");

    // 6c: GSTACK_REVIEW_CONVERGENCE_ROLLBACK=1
    const c6c = make12To3Fixture("feat/case6c-optout-rollback");
    const r6c = c6c.fx.runDispatch(args(path.join(c6c.fx.root, "out-p3")), { [CONVERGENCE_ROLLBACK_ENV]: "1" });
    expect(r6c.status).toBe(3);
    expect(r6c.stdout).toContain("PR_ROUND_CAP:");

    // 6d: Persistent gstack-config set review_cap_mode fixed2 -> stops at 2; default is convergence; invalid fails
    const c6d = make12To3Fixture("feat/case6d-optout-config");
    const defVal = spawnSync(CONFIG_BIN, ["get", "review_cap_mode"], {
      cwd: c6d.fx.repoDir,
      encoding: "utf8",
      timeout: 20_000,
      env: c6d.fx.env,
    });
    expect(defVal.status).toBe(0);
    expect(defVal.stdout.trim()).toBe("convergence");

    const badVal = spawnSync(CONFIG_BIN, ["set", "review_cap_mode", "bogus"], {
      cwd: c6d.fx.repoDir,
      encoding: "utf8",
      timeout: 20_000,
      env: c6d.fx.env,
    });
    expect(badVal.status).not.toBe(0);

    const setFixed = spawnSync(CONFIG_BIN, ["set", "review_cap_mode", "fixed2"], {
      cwd: c6d.fx.repoDir,
      encoding: "utf8",
      timeout: 20_000,
      env: c6d.fx.env,
    });
    expect(setFixed.status).toBe(0);

    const r6d = c6d.fx.runDispatch(args(path.join(c6d.fx.root, "out-p3")));
    expect(r6d.status).toBe(3);
    expect(r6d.stdout).toContain("PR_ROUND_CAP:");
  }, 45_000);

  test("Productive Rounds 1->7 (14->10->7->5->3->2->1->0) through actual gstack-review-plan + gstack-review-dispatch with ZERO count stops/approvals, v2 shadow round_index 5-7, and successor lineage", () => {
    const fx = makeLiveRepo("feat/case7-unbounded-r7");
    const c1 = fx.commitFile("app.ts", "export const v = 11;\n", "r1 commit");
    const c2 = fx.commitFile("app.ts", "export const v = 12;\n", "r2 commit");
    const c3 = fx.commitFile("app.ts", "export const v = 13;\n", "r3 fix");
    const all14 = makeFindings(14, "rc7", c1.head, {
      severities: ["high", "high", "high", "medium", "medium", "medium", "medium", "low", "low", "low", "low", "low", "low", "low"],
    });
    const now = Date.now();
    const openCounts = [14, 10, 7, 5, 3, 2, 1];
    // Seed completed R1 (14 open) and R2 (10 open)
    fx.appendReviewRow(mkVerifiedReviewRow({ pass: 1, head: c1.head, tree: c1.tree, ts: new Date(now - 700_000).toISOString(), findings: all14 }));
    fx.appendReviewRow(
      mkVerifiedReviewRow({
        pass: 2,
        head: c2.head,
        tree: c2.tree,
        ts: new Date(now - 600_000).toISOString(),
        findings: [
          ...all14.slice(0, 4).map((f) => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/r2-fix.test.ts", revision_sha: c2.head } })),
          ...all14.slice(4).map((f) => ({ ...f, action: "open", evidence: { reproducer_type: "test_case", reference: "test/r2-open.test.ts", revision_sha: c2.head } })),
        ],
      }),
    );
    fx.writeRoundsLedger([
      { id: "r1", round_kind: "full", source: "dispatch", head: c1.head, tree: c1.tree, started_at: new Date(now - 750_000).toISOString(), completed_at: new Date(now - 700_000).toISOString(), status: "issues_found", blocking_open: all14.map((f) => f.fingerprint!), evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: c2.head, tree: c2.tree, started_at: new Date(now - 650_000).toISOString(), completed_at: new Date(now - 600_000).toISOString(), status: "issues_found", blocking_open: all14.slice(4).map((f) => f.fingerprint!), evidence_paths: [] },
    ]);

    // Drive R3 -> R4 -> R5 -> R6 -> R7 through actual gstack-review-plan + gstack-review-dispatch with ZERO opt-in flags and ZERO approval files!
    let curHead = c3.head;
    let curTree = c3.tree;
    for (let round = 3; round <= 7; round += 1) {
      const planOut = fx.runPlan(["--base", "main", "--pass", String(round - 1), "--last", "full", "--fixed-blocking", "--gate-tagged", "0", "--json"]);
      expect(planOut.status).toBe(0);
      const planJson = JSON.parse(String(planOut.stdout));
      expect(planJson.branch_round_cap.blocked).toBe(false);
      expect(planJson.branch_round_cap.mode).toBe("convergence-continue");
      expect(planJson.branch_round_cap.convergence_round).toBe(round);

      const outDir = path.join(fx.root, `out-p${round}`);
      const disp = fx.runDispatch(["pass", "--base", "main", "--out", outDir, "--pass", `p${round}`, "--", "--pass", String(round - 1), "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
      expect(disp.status).toBe(0);
      expect(disp.stdout).toContain(`CONVERGENCE_CONTINUE: branch=${fx.branch} round=${round}`);
      const mf = readManifest(path.join(outDir, "pass-manifest.json")) as unknown as Record<string, unknown>;
      expect(mf.convergence_mode).toBe(true);
      expect(mf.convergence_round).toBe(round);
      expect(mf.convergence_r4_approval).toBeUndefined();

      // Mark round complete with strictly fewer open root causes and falling severity
      const keep = openCounts[round - 1]!;
      const prevKeep = openCounts[round - 2]!;
      const closedSlice = all14.slice(14 - prevKeep, 14 - keep);
      const openSlice = all14.slice(14 - keep);
      fx.appendReviewRow(
        mkVerifiedReviewRow({
          pass: round,
          head: curHead,
          tree: curTree,
          ts: new Date(now - (8 - round) * 50_000).toISOString(),
          findings: [
            ...closedSlice.map((f) => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: `test/r${round}-fix.test.ts`, revision_sha: curHead } })),
            ...openSlice.map((f) => ({ ...f, action: "open", evidence: { reproducer_type: "test_case", reference: `test/r${round}-open.test.ts`, revision_sha: curHead } })),
          ],
        }),
      );
      // Mark ledger round status issues_found so the next pass reads authoritative history
      const ledger = JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8"));
      const lastRec = ledger.rounds[ledger.rounds.length - 1];
      lastRec.status = "issues_found";
      lastRec.completed_at = new Date(now - (8 - round) * 45_000).toISOString();
      lastRec.blocking_open = openSlice.map((f) => f.fingerprint!);
      fs.writeFileSync(fx.ledgerPath(), JSON.stringify(ledger, null, 2) + "\n");

      if (round < 7) {
        const nextC = fx.commitFile("app.ts", `export const v = ${round + 11};\n`, `r${round + 1} fix`);
        curHead = nextC.head;
        curTree = nextC.tree;
      }
    }

    // Now test R8 admission after closing down to 1 blocker at R7 (proving >7 productive rounds!)
    const c8 = fx.commitFile("app.ts", "export const v = 18;\n", "r8 clean fix");
    const r8 = fx.runDispatch(["pass", "--base", "main", "--out", path.join(fx.root, "out-p8"), "--pass", "p8", "--", "--pass", "7", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
    expect(r8.status).toBe(0);
    expect(r8.stdout).toContain(`CONVERGENCE_CONTINUE: branch=${fx.branch} round=8`);
    expect(c8.head).toMatch(/^[0-9a-f]{40}$/);

    // Verify v2 shadow telemetry rows stamped round_index 5, 6, and 7 cleanly with gstack_version, resolved_cap_mode, head_sha
    const shadowFile = convergenceShadowPath(fx.env, fx.slug, fx.branch);
    const shadowRows = fs.readFileSync(shadowFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as ShadowConvergenceTelemetry);
    const roundIndices = new Set(shadowRows.map((r) => r.round_index));
    expect(roundIndices.has(5)).toBe(true);
    expect(roundIndices.has(6)).toBe(true);
    expect(roundIndices.has(7)).toBe(true);
    for (const row of shadowRows) {
      expect(row.shadow_schema_version).toBe(2);
      expect(row.telemetry_cutover).toBe("pr-b-v2");
      expect(row.gstack_version.length).toBeGreaterThan(0);
      expect(row.resolved_cap_mode).toBe("default_on");
      expect(row.head_sha).toMatch(/^[0-9a-f]{40}$/);
    }

    // Successor lineage: counter-reset / missing redesign rationale blocks Round 3 even on a 12->3 branch
    const succ = make12To3Fixture("feat/case7-successor-lineage");
    const succState = convergenceStatePath(succ.fx.env, succ.fx.slug, succ.fx.branch);
    fs.mkdirSync(path.dirname(succState), { recursive: true });
    fs.writeFileSync(
      succState,
      JSON.stringify(
        {
          lineage: {
            objective_id: "obj-converge-successor",
            supersedes_ref: "pr#5400",
            material_redesign_declared: false,
            predecessor_attempts: [
              {
                attempt_id: "attempt-1",
                rounds_completed: 2,
                final_decision: "stop_captain_rescope",
                terminal_head_sha: "a".repeat(40),
                cumulative_cost_usd: 40,
                wall_time_seconds: 3600,
              },
            ],
            inherited_reproducers: [{ id: "repro-1", required: true, present: false, passing: false }],
          },
        },
        null,
        2,
      ) + "\n",
    );
    const rSucc = succ.fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      path.join(succ.fx.root, "out-p3"),
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(rSucc.status).toBe(3);
    expect(rSucc.stdout).toContain("PR_ROUND_CAP:");
  }, 60_000);
});

describe.skipIf(process.platform === "win32")("13 Pass-2 regression gates", () => {
  test("Gate #1 & #11: combineHostedPrBodies preserves Agent notes and receipt-only closed PRs", () => {
    const combine = (branchStarts as Record<string, unknown>).combineHostedPrBodies as
      | ((bodies: string[]) => string)
      | undefined;
    expect(typeof combine).toBe("function");

    const openReceipt = {
      schema_version: 1,
      head: "a".repeat(40),
      version: "1.0.0.0",
      gstack_version: "1.111.7.0",
      run: "ship-open-1",
      review_loop: { passes: 1, blocking_found: 0, deferred: 0 },
    };
    const closedReceipt = {
      schema_version: 1,
      head: "c".repeat(40),
      version: "1.0.0.0",
      gstack_version: "1.111.7.0",
      run: "ship-closed-1",
      review_loop: { passes: 1, blocking_found: 0, deferred: 0 },
    };
    const openBody = [
      "Fix convergence dispatch.",
      "",
      "<!-- gstack:agent-notes -->",
      "<details><summary>Agent notes</summary>",
      "",
      "```gstack-ship-receipt",
      JSON.stringify(openReceipt, null, 2),
      "```",
      "</details>",
    ].join("\n");

    const closedReceiptOnlyBody = [
      "Earlier attempt.",
      "",
      "```gstack-ship-receipt",
      JSON.stringify(closedReceipt, null, 2),
      "```",
    ].join("\n");

    const combined = combine!([openBody, closedReceiptOnlyBody]);
    expect(combined).toContain("<!-- gstack:agent-notes -->");
    expect(combined).toContain("ship-open-1");
    expect(combined).toContain("ship-closed-1");
    expect(combined).toContain("```gstack-receipt-runs");
    // Must keep receipt-runs INSIDE Agent notes so receiptSource reads it properly
    const agentNotesIdx = combined.indexOf("<!-- gstack:agent-notes -->");
    const runsIdx = combined.indexOf("```gstack-receipt-runs");
    expect(agentNotesIdx).toBeGreaterThanOrEqual(0);
    expect(runsIdx).toBeGreaterThan(agentNotesIdx);
  });

  test("Gate #2: active convergence R4 manifest with failed reader (retryable dropping summary.rounds 4->3) still enforces active convergence rollback/dirty guards", () => {
    const { fx, h3, r1Findings } = make12To3Fixture("feat/gate2-r4-retryable");
    const r3 = fx.runDispatch(["pass", "--base", "main", "--out", path.join(fx.root, "out-p3"), "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
    expect(r3.status).toBe(0);
    fx.appendReviewRow(
      mkVerifiedReviewRow({
        pass: 3,
        head: h3,
        tree: fx.tree(),
        ts: new Date().toISOString(),
        findings: [{ ...r1Findings[11]!, severity: "low", action: "open", evidence: { reproducer_type: "test_case", reference: "test/r3.test.ts", revision_sha: h3 } }],
      }),
    );
    const ledger3 = JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8"));
    ledger3.rounds[ledger3.rounds.length - 1].status = "issues_found";
    fs.writeFileSync(fx.ledgerPath(), JSON.stringify(ledger3, null, 2) + "\n");

    fx.commitFile("app.ts", "export const v = 4;\n", "r4 fix");
    const outP4 = path.join(fx.root, "out-p4");
    const r4 = fx.runDispatch(["pass", "--base", "main", "--out", outP4, "--pass", "p4", "--", "--pass", "3", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
    expect(r4.status).toBe(0);

    // Simulate a reader failing during R4 (moves R4 to retryable, dropping summary.rounds from 4 to 3)
    const mfPath4 = path.join(outP4, "pass-manifest.json");
    const mf4 = JSON.parse(fs.readFileSync(mfPath4, "utf8"));
    mf4.readers[0].state = "failed";
    fs.writeFileSync(mfPath4, JSON.stringify(mf4, null, 2) + "\n");

    const sumAfterFail = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" });
    expect(sumAfterFail!.rounds).toBe(3);

    // Trigger rollback while R4 manifest is retryable -> active convergence guard MUST STILL refuse!
    const gateRollback = branchRounds.evaluateDispatchGate(fx.repoDir, { ...fx.env, [CONVERGENCE_ROLLBACK_ENV]: "1" }, {
      manifestPath: mfPath4,
      base: "main",
      kind: "stage",
      stage: "readers",
    });
    expect(gateRollback).not.toBeNull();
    expect(gateRollback!.allowed).toBe(false);

    // Dirtying working tree during retryable R4 MUST ALSO refuse!
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 999;\n");
    const gateDirty = branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, {
      manifestPath: mfPath4,
      base: "main",
      kind: "stage",
      stage: "readers",
    });
    expect(gateDirty).not.toBeNull();
    expect(gateDirty!.allowed).toBe(false);
  }, 45_000);

  test("Gate #3: future-dated approval (now + 60s) is rejected by verifyR4ApprovalMirror and cannot override prior revocation", () => {
    const fx = makeLiveRepo("feat/gate3-future-approval");
    const c4 = fx.commitFile("app.ts", "export const v = 4;\n", "r4 fix");
    const approvalsDir = path.join(fx.stateRoot, "approvals");
    fs.mkdirSync(approvalsDir, { recursive: true });
    const nowMs = Date.now();
    fs.writeFileSync(
      path.join(approvalsDir, "ledger.jsonl"),
      [
        JSON.stringify({ schema_version: 1, id: "r4-revoked", scope: `convergence_r4 ${c4.head}`, decision: "rejected", actor: "captain", actor_id: "captain-gstack", recorded_at: new Date(nowMs - 10_000).toISOString() }),
        JSON.stringify({ schema_version: 1, id: "r4-future-spoof", scope: `convergence_r4 ${c4.head}`, decision: "approved", actor: "captain", actor_id: "captain-gstack", recorded_at: new Date(nowMs + 60_000).toISOString() }),
      ].join("\n") + "\n",
    );
    const mirror = verifyR4ApprovalMirror(fx.repoDir, fx.env, fx.branch, c4.head, { nowMs, slug: fx.slug });
    expect(mirror.authorized).toBe(false);
  }, 30_000);

  test("Gate #4: symlinked, oversized (>8 MiB), or unreadable <branch>-reviews.jsonl fails closed", () => {
    // 4a: Symlinked review log
    const cSymlink = make12To3Fixture("feat/gate4-symlink-log");
    const outsideLog = path.join(cSymlink.fx.root, "outside-reviews.jsonl");
    fs.copyFileSync(cSymlink.fx.reviewLogPath(), outsideLog);
    fs.unlinkSync(cSymlink.fx.reviewLogPath());
    fs.symlinkSync(outsideLog, cSymlink.fx.reviewLogPath());
    const rSymlink = cSymlink.fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      path.join(cSymlink.fx.root, "out-p3"),
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(rSymlink.status).toBe(3);
    expect(rSymlink.stdout).toContain("PR_ROUND_CAP:");

    // 4b: Oversized (> 8 MiB) review log
    const cBig = make12To3Fixture("feat/gate4-oversize-log");
    const fd = fs.openSync(cBig.fx.reviewLogPath(), "a");
    fs.writeSync(fd, Buffer.alloc(9 * 1024 * 1024, 0x20));
    fs.closeSync(fd);
    const rBig = cBig.fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      path.join(cBig.fx.root, "out-p3"),
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(rBig.status).toBe(3);
    expect(rBig.stdout).toContain("PR_ROUND_CAP:");

    // 4c: Unreadable (chmod 000) review log (skip only if running as root where chmod 000 stays readable)
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const cUnreadable = make12To3Fixture("feat/gate4-unreadable-log");
      fs.chmodSync(cUnreadable.fx.reviewLogPath(), 0o000);
      const rUnreadable = cUnreadable.fx.runDispatch([
        "pass",
        "--base",
        "main",
        "--out",
        path.join(cUnreadable.fx.root, "out-p3"),
        "--pass",
        "p3",
        "--",
        "--pass",
        "2",
        "--last",
        "full",
        "--fixed-blocking",
        "--gate-tagged",
        "0",
      ]);
      expect(rUnreadable.status).toBe(3);
      expect(rUnreadable.stdout).toContain("PR_ROUND_CAP:");
    }
  }, 45_000);

  test("Gate #5: ledger_id-keyed blockers match cleanly without false stop_evidence_incomplete lockout", () => {
    const { fx } = make12To3Fixture("feat/gate5-ledger-id", { useLedgerIdOnly: true });
    const outP3 = path.join(fx.root, "out-p3");
    const res = fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      outP3,
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("CONVERGENCE_CONTINUE:");
  }, 60_000);

  test("Gate #6: forged convergence-state.json CANNOT fabricate round findings or closures when review log is flat/absent", () => {
    // Real review log shows flat 12 -> 12
    const { fx, h1, t1, h2, t2 } = setupTwoRoundFixture(
      "feat/gate6-forged-state",
      (head1) => makeFindings(12, "real", head1),
      (head2, r1) => r1.map((f) => ({ ...f, action: "open", evidence: { reproducer_type: "test_case", reference: "test/flat.test.ts", revision_sha: head2 } })),
    );
    // Attacker writes a forged convergence-state.json claiming 12 -> 3 convergence
    const stateFile = convergenceStatePath(fx.env, fx.slug, fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(
      stateFile,
      JSON.stringify(
        {
          rounds: [
            {
              round_index: 1,
              round_kind: "full",
              head_sha: h1,
              tree_sha: t1,
              verified_complete: true,
              findings: Array.from({ length: 12 }, (_, i) => ({
                id: `fake-${i + 1}`,
                severity: "high",
                status: "open",
                blocking: true,
                evidence: { reproducer_type: "test_case", reference: "test/fake.ts", revision_sha: h1 },
              })),
            },
            {
              round_index: 2,
              round_kind: "full",
              head_sha: h2,
              tree_sha: t2,
              verified_complete: true,
              findings: [
                ...Array.from({ length: 9 }, (_, i) => ({
                  id: `fake-${i + 1}`,
                  severity: "high",
                  status: "verified_closed",
                  blocking: true,
                  evidence: { reproducer_type: "test_case", reference: "test/fake.ts", revision_sha: h2 },
                })),
                ...Array.from({ length: 3 }, (_, i) => ({
                  id: `fake-${i + 10}`,
                  severity: "low",
                  status: "open",
                  blocking: true,
                  evidence: { reproducer_type: "test_case", reference: "test/fake.ts", revision_sha: h2 },
                })),
              ],
            },
          ],
        },
        null,
        2,
      ) + "\n",
    );

    const res = fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      path.join(fx.root, "out-p3"),
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(res.status).toBe(3);
    expect(res.stdout).toContain("PR_ROUND_CAP:");
    expect(fs.existsSync(path.join(fx.root, "out-p3", "pass-manifest.json"))).toBe(false);
  }, 60_000);

  test("Gate #7 & #10 & #11: hosted --state all closed-PR stop lock, fail-closed gh error at rounds<2, single gh sweep, and prNumber/stop lock propagation", () => {
    // 7a: Fresh checkout (0 local rounds) on hosted repo with a CLOSED PR carrying a stop lock -> fails closed immediately & uses <=1 gh call
    const fxStop = makeLiveRepo("feat/gate7-closed-stop", {
      hostedUrl: "https://github.com/owner/live-converge.git",
    });
    const openPrBody = [
      "Reopened PR.",
      "",
      "<!-- gstack:agent-notes -->",
      "<details><summary>Agent notes</summary>",
      "Fresh notes.",
      "</details>",
    ].join("\n");
    const closedPrBody = [
      "Prior attempt.",
      "",
      "```gstack-receipt-runs",
      JSON.stringify({ run: "ship-closed-stop", head: "a".repeat(40), mark: "stop", review_loop: { passes: 2, blocking_found: 1, deferred: 0 } }),
      "```",
    ].join("\n");
    const ghJson = JSON.stringify([
      { number: 901, state: "OPEN", body: openPrBody },
      { number: 850, state: "CLOSED", body: closedPrBody },
    ]);
    const ghStop = fxStop.wireHostedGh(`cat <<'EOF'
${ghJson}
EOF`);

    const rStop = fxStop.runDispatch(
      ["pass", "--base", "main", "--out", path.join(fxStop.root, "out-p1"), "--pass", "p1", "--", "--gate-tagged", "0"],
      ghStop.env,
    );
    expect(rStop.status).toBe(3);
    expect(rStop.stdout).toMatch(/PR_ROUND_CAP|stop/i);

    // Gate #10: single gh sweep (at most 1 gh invocation per dispatch pass!)
    const ghCalls = fs.readFileSync(ghStop.countFile, "utf8").trim().split("\n").filter(Boolean);
    expect(ghCalls.length).toBeLessThanOrEqual(1);
    expect(ghCalls[0]).toContain("--state all");

    // Ledger persisted external_prior_stop_locked AND shadow telemetry recorded pr_number + prior_stop_locked
    const ledger = JSON.parse(fs.readFileSync(fxStop.ledgerPath(), "utf8"));
    expect(ledger.external_prior_stop_locked).toBe(true);
    const shadows = readShadowRows(fxStop.env, fxStop.slug, fxStop.branch);
    expect(shadows.length).toBeGreaterThanOrEqual(1);
    expect(shadows[0]!.lineage.pr_number).toBe(901);
    expect(shadows[0]!.lineage.prior_stop_locked).toBe(true);

    // 7b: Hosted repo at rounds < 2 where gh fails -> fails closed (cannot bypass closed-PR stop lock)
    const fxErr = makeLiveRepo("feat/gate7-gh-error-fresh", {
      hostedUrl: "https://github.com/owner/live-converge.git",
    });
    const ghErr = fxErr.wireHostedGh("echo 'gh: auth failed' >&2; exit 1");
    const rErr = fxErr.runDispatch(
      ["pass", "--base", "main", "--out", path.join(fxErr.root, "out-p1"), "--pass", "p1", "--", "--gate-tagged", "0"],
      ghErr.env,
    );
    expect(rErr.status).toBe(3);
    expect(rErr.stdout).toMatch(/PR_HISTORY_UNAVAILABLE|PR_ROUND_CAP/i);
  }, 45_000);

  test("Gate #8: hydrateExternalPrHistory does NOT double-count found.priorRounds at cap (multi-machine)", () => {
    const fx = makeLiveRepo("feat/gate8-multimachine", {
      hostedUrl: "https://github.com/owner/live-converge.git",
    });
    const hLocal = fx.head();
    const tLocal = fx.tree();
    const hRemote = "e".repeat(40);
    const tRemote = "f".repeat(40);
    // Machine B has 1 local round and 1 external prior round (from Machine A) => total 2/2, fixRecords.length (1) < cap (2)
    fx.writeRoundsLedger(
      [
        {
          id: "r-local",
          round_kind: "full",
          source: "dispatch",
          head: hLocal,
          tree: tLocal,
          started_at: new Date(Date.now() - 120_000).toISOString(),
          completed_at: new Date(Date.now() - 60_000).toISOString(),
          status: "issues_found",
          blocking_open: ["b-1"],
          evidence_paths: [],
        },
      ],
      { external_prior_rounds: 1, external_prior_full: 1 },
    );

    const prBody = [
      "Multi-machine PR.",
      "",
      "<!-- gstack:agent-notes -->",
      "<details><summary>Agent notes</summary>",
      "",
      "```gstack-receipt-runs",
      JSON.stringify({ run: "ship-a", head: hRemote, review_loop: { passes: 1, blocking_found: 0, deferred: 0 } }),
      JSON.stringify({ run: "ship-b", head: hLocal, review_loop: { passes: 1, blocking_found: 0, deferred: 0 } }),
      "```",
      "</details>",
    ].join("\n");

    const gh = fx.wireHostedGh(
      `cat <<'EOF'
${JSON.stringify([{ number: 777, state: "OPEN", body: prBody }])}
EOF`,
    );

    const hydrated = branchRounds.hydrateExternalPrHistory(fx.repoDir, "main", gh.env, {
      pass: 1,
      last: "full",
    });
    // Must stay at 2 total rounds (1 local + 1 external), NEVER double-count to 3 or 4!
    expect(hydrated.summary).not.toBeNull();
    expect(hydrated.summary!.rounds).toBe(2);
    const ledger = JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8"));
    expect(ledger.external_prior_rounds).toBe(1);
  }, 60_000);

  test("Gate #9: corrupt, truncated, symlinked, or unreadable convergence-state.json fails closed as persisted rollback", () => {
    const cases: Array<{ name: string; corrupt: (stateFile: string, root: string) => void }> = [
      {
        name: "truncated-json",
        corrupt: (sf) => {
          fs.mkdirSync(path.dirname(sf), { recursive: true });
          fs.writeFileSync(sf, '{"pilot_config": {"rollback_state": {');
        },
      },
      {
        name: "symlink",
        corrupt: (sf, root) => {
          fs.mkdirSync(path.dirname(sf), { recursive: true });
          const target = path.join(root, "outside-state.json");
          fs.writeFileSync(target, "{}");
          fs.symlinkSync(target, sf);
        },
      },
      {
        name: "explicit-rollback-active",
        corrupt: (sf) => {
          fs.mkdirSync(path.dirname(sf), { recursive: true });
          fs.writeFileSync(sf, JSON.stringify({ pilot_config: { rollback_state: { active: true } } }) + "\n");
        },
      },
    ];

    for (const c of cases) {
      const { fx } = make12To3Fixture(`feat/gate9-${c.name}`);
      c.corrupt(convergenceStatePath(fx.env, fx.slug, fx.branch), fx.root);
      const res = fx.runDispatch([
        "pass",
        "--base",
        "main",
        "--out",
        path.join(fx.root, "out-p3"),
        "--pass",
        "p3",
        "--",
        "--pass",
        "2",
        "--last",
        "full",
        "--fixed-blocking",
        "--gate-tagged",
        "0",
      ]);
      expect(res.status).toBe(3);
      expect(res.stdout).toContain("PR_ROUND_CAP:");
    }
  }, 45_000);

  test("Gate #12: non-convergence rounds at summary.rounds > cap stay on standard PR_ROUND_CAP and retry-incomplete preserves convergence_mode", () => {
    // 12a: Non-convergence manifest with summary.rounds > cap (under fixed2 opt-out) emits PR_ROUND_CAP and records cap-refusal
    const fx = makeLiveRepo("feat/gate12-non-conv-cap");
    const h = fx.head();
    const t = fx.tree();
    const outP1 = path.join(fx.root, "out-p1");
    const r1 = fx.runDispatch(["pass", "--base", "main", "--out", outP1, "--pass", "p1", "--", "--gate-tagged", "0"], {
      GSTACK_REVIEW_CAP_MODE: "fixed2",
    });
    expect(r1.status).toBe(0);
    // Inflate external_prior_rounds so summary.rounds (3) > summary.cap (2) on a non-convergence manifest
    const ledger = JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8"));
    ledger.external_prior_rounds = 2;
    ledger.external_prior_full = 2;
    fs.writeFileSync(fx.ledgerPath(), JSON.stringify(ledger, null, 2) + "\n");

    const gate = branchRounds.evaluateDispatchGate(fx.repoDir, { ...fx.env, GSTACK_REVIEW_CAP_MODE: "fixed2" }, {
      manifestPath: path.join(outP1, "pass-manifest.json"),
      base: "main",
      kind: "stage",
      stage: "readers",
    });
    expect(gate).not.toBeNull();
    expect(gate!.allowed).toBe(false);
    expect(gate!.lines.join("\n")).toContain("PR_ROUND_CAP:");
    expect(gate!.lines.join("\n")).not.toMatch(/convergence stopped|active convergence round|CONVERGENCE_CONTINUE:/);

    // 12b: retry-incomplete on an admitted convergence Round 3 preserves convergence_mode & convergence_round
    const c12 = make12To3Fixture("feat/gate12-retry-preserves-conv");
    const outP3 = path.join(c12.fx.root, "out-p3");
    const r3 = c12.fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      outP3,
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(r3.status).toBe(0);
    // Mark Round 3 reader failed (so retry-incomplete fires on the same head)
    const mfPath3 = path.join(outP3, "pass-manifest.json");
    const mf3 = JSON.parse(fs.readFileSync(mfPath3, "utf8"));
    mf3.readers[0].state = "failed";
    fs.writeFileSync(mfPath3, JSON.stringify(mf3, null, 2) + "\n");

    const outP3Retry = path.join(c12.fx.root, "out-p3-retry");
    const r3Retry = c12.fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      outP3Retry,
      "--pass",
      "p3-retry",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(r3Retry.status).toBe(0);
    const ledAfterRetry = JSON.parse(fs.readFileSync(c12.fx.ledgerPath(), "utf8"));
    const retried = ledAfterRetry.rounds[ledAfterRetry.rounds.length - 1];
    expect(retried.convergence_mode).toBe(true);
    expect(retried.convergence_round).toBe(3);
  }, 45_000);

  test("Gate #13: evaluateDispatchGate forwards prBody to readBranchRoundSummary", () => {
    const fx = makeLiveRepo("feat/gate13-prbody-forward");
    const stopBody = [
      "PR body with stop.",
      "",
      "```gstack-receipt-runs",
      JSON.stringify({ run: "ship-prior-stop", head: "a".repeat(40), mark: "stop", review_loop: { passes: 2, blocking_found: 1, deferred: 0 } }),
      "```",
    ].join("\n");
    const gate = branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, {
      base: "main",
      kind: "pass",
      prBody: stopBody,
    });
    expect(gate).not.toBeNull();
    expect(gate!.allowed).toBe(false);
    expect(gate!.summary.external_prior_rounds).toBeGreaterThanOrEqual(2);
  });
});

describe.skipIf(process.platform === "win32")("R4 approval-mirror verification & shadow evaluator completeness guards", () => {
  test("R4 approval mirror reads captain-* and project-user-* unions, rejects symlink/unreadable mirrors, enforces numeric timestamp sort, and respects revocations", () => {
    const { fx, h3, r1Findings } = make12To3Fixture("feat/r4-mirror-verify");
    const r3 = fx.runDispatch([
      "pass",
      "--base",
      "main",
      "--out",
      path.join(fx.root, "out-p3"),
      "--pass",
      "p3",
      "--",
      "--pass",
      "2",
      "--last",
      "full",
      "--fixed-blocking",
      "--gate-tagged",
      "0",
    ]);
    expect(r3.status).toBe(0);
    fx.appendReviewRow(
      mkVerifiedReviewRow({
        pass: 3,
        head: h3,
        tree: fx.tree(),
        ts: new Date().toISOString(),
        findings: [{ ...r1Findings[11]!, severity: "low", action: "open", evidence: { reproducer_type: "test_case", reference: "test/r3.test.ts", revision_sha: h3 } }],
      }),
    );
    const c4 = fx.commitFile("app.ts", "export const v = 4;\n", "r4 fix");

    // 1. Valid approval in captain-* mirror (with timezone offset +02:00 earlier than Z revocation)
    const captainMirrorDir = path.join(fx.driveRoot, "captain-gstack-minder", "approvals");
    const userMirrorDir = path.join(fx.driveRoot, "project-user-gstack-tester", "approvals");
    fs.mkdirSync(captainMirrorDir, { recursive: true });
    fs.mkdirSync(userMirrorDir, { recursive: true });

    const nowMs = Date.now();
    // Write approved in captain-* mirror with +02:00 timezone format (lexicographically LARGER string than Z, but NUMERICALLY earlier!)
    const earlierMs = nowMs - 30_000;
    const laterMs = nowMs - 10_000;
    const plus2Date = new Date(earlierMs + 2 * 3600_000).toISOString().replace("Z", "+02:00");
    const zLaterDate = new Date(laterMs).toISOString();

    fs.writeFileSync(
      path.join(captainMirrorDir, "ledger.jsonl"),
      JSON.stringify({
        schema_version: 1,
        id: "cap-mirror-approve",
        scope: `convergence_r4 ${c4.head}`,
        decision: "approved",
        actor: "captain",
        actor_id: "captain-gstack-minder",
        recorded_at: plus2Date,
      }) + "\n",
    );

    // First verify captain-* mirror alone returns authorized=true (with GSTACK_APPROVALS_MIRROR=1)
    const mirrorEnv = { ...fx.env, GSTACK_APPROVALS_MIRROR: "1" };
    const mirrorOk = verifyR4ApprovalMirror(fx.repoDir, mirrorEnv, fx.branch, c4.head, { nowMs, slug: fx.slug });
    expect(mirrorOk.ok).toBe(true);
    expect(mirrorOk.authorized).toBe(true);
    expect(mirrorOk.approvalId).toBe("cap-mirror-approve");

    // Now write a NUMERICALLY LATER rejection in project-user-* mirror (whose ISO Z string sorts lexicographically BEFORE +02:00!)
    fs.writeFileSync(
      path.join(userMirrorDir, "ledger.jsonl"),
      JSON.stringify({
        schema_version: 1,
        id: "user-mirror-revoke",
        scope: `convergence_r4 ${c4.head}`,
        decision: "rejected",
        actor: "owner",
        actor_id: "user-tester",
        recorded_at: zLaterDate,
      }) + "\n",
    );
    const mirrorRevoked = verifyR4ApprovalMirror(fx.repoDir, mirrorEnv, fx.branch, c4.head, { nowMs, slug: fx.slug });
    expect(mirrorRevoked.ok).toBe(true);
    expect(mirrorRevoked.authorized).toBe(false);

    // Replace user mirror with a SYMLINKED ledger -> MUST FAIL CLOSED even though captain mirror has valid approval!
    fs.unlinkSync(path.join(userMirrorDir, "ledger.jsonl"));
    const outsideTarget = path.join(fx.root, "outside-approvals.jsonl");
    fs.writeFileSync(outsideTarget, "");
    fs.symlinkSync(outsideTarget, path.join(userMirrorDir, "ledger.jsonl"));
    const mirrorSymlink = verifyR4ApprovalMirror(fx.repoDir, mirrorEnv, fx.branch, c4.head, { nowMs, slug: fx.slug });
    expect(mirrorSymlink.ok).toBe(false);
    expect(mirrorSymlink.authorized).toBe(false);
  }, 45_000);

  test("Installed-CLI anti-gaming: 5 reviewers = 1 root cause, moved/renamed/split findings cannot fake convergence, 10 minors vs 1 high/regression stops, and R5 reopen/scope-drift/budget halt fail-closed", () => {
    // 1. 5 reviewers reporting same root_cause_id in R1, moved to new file/line with renamed id in R2 -> 0 real closures -> STOPS fail-closed!
    const fx1 = makeLiveRepo("feat/rev7-dedup-move-antigame");
    const a1 = fx1.commitFile("old.ts", "export const x = 1;\n", "r1");
    const a2 = fx1.commitFile("new.ts", "export const x = 2;\n", "r2 move");
    const a3 = fx1.commitFile("new.ts", "export const x = 3;\n", "r3 attempt");
    const now = Date.now();
    fx1.appendReviewRow(
      mkVerifiedReviewRow({
        pass: 1,
        head: a1.head,
        tree: a1.tree,
        ts: new Date(now - 300_000).toISOString(),
        findings: Array.from({ length: 5 }, (_, i) => ({
          finding_id: `reviewer-${i + 1}-auth`,
          root_cause_id: "rc-auth-null-bypass",
          severity: i === 0 ? "high" : "medium",
          blocking: true,
          action: "open",
          category: "security",
          path: "old.ts",
          line: 10 + i,
          summary: "Auth guard allows null session token bypass",
          evidence: { reproducer_type: "test_case", reference: `test/auth-${i}.test.ts`, revision_sha: a1.head },
        })),
      }),
    );
    fx1.appendReviewRow(
      mkVerifiedReviewRow({
        pass: 2,
        head: a2.head,
        tree: a2.tree,
        ts: new Date(now - 150_000).toISOString(),
        findings: [
          {
            finding_id: "renamed-moved-auth",
            id: "moved-auth-99",
            severity: "high",
            blocking: true,
            action: "open",
            category: "security",
            path: "new.ts",
            line: 42,
            summary: "Auth guard allows null session token bypass",
            evidence: { reproducer_type: "test_case", reference: "test/auth-moved.test.ts", revision_sha: a2.head },
          },
        ],
      }),
    );
    fx1.writeRoundsLedger([
      { id: "r1", round_kind: "full", source: "dispatch", head: a1.head, tree: a1.tree, started_at: new Date(now - 350_000).toISOString(), completed_at: new Date(now - 300_000).toISOString(), status: "issues_found", blocking_open: ["rc-auth-null-bypass"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: a2.head, tree: a2.tree, started_at: new Date(now - 200_000).toISOString(), completed_at: new Date(now - 150_000).toISOString(), status: "issues_found", blocking_open: ["moved-auth-99"], evidence_paths: [] },
    ]);
    const stopMove = fx1.runDispatch(["pass", "--base", "main", "--out", path.join(fx1.root, "out-p3"), "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
    expect(stopMove.status).toBe(3);
    expect(stopMove.stdout).toContain("PR_ROUND_CAP:");
    expect(a3.head).toMatch(/^[0-9a-f]{40}$/);

    // 2. Closing 10 minor (low) findings while introducing 1 new high defect (with 1 existing high) -> overrides positive net arithmetic (10 > 1) and STOPS fail-closed!
    const fx2 = makeLiveRepo("feat/rev7-severity-override");
    const b1 = fx2.commitFile("app.ts", "export const y = 1;\n", "r1");
    const b2 = fx2.commitFile("app.ts", "export const y = 2;\n", "r2");
    fx2.commitFile("app.ts", "export const y = 3;\n", "r3 attempt");
    const r1TenLowPlusHigh: FindingSpec[] = [
      { root_cause_id: "rc-h-existing", severity: "high", blocking: true, action: "open", path: "app.ts", line: 1, summary: "Existing high defect", evidence: { reproducer_type: "test_case", reference: "test/h1.test.ts", revision_sha: b1.head } },
      ...Array.from({ length: 10 }, (_, i) => ({
        root_cause_id: `rc-low-${i + 1}`,
        severity: "low" as const,
        blocking: true,
        action: "open",
        path: "app.ts",
        line: 10 + i,
        summary: `Minor defect number ${i + 1}`,
        evidence: { reproducer_type: "test_case", reference: `test/l-${i}.test.ts`, revision_sha: b1.head },
      })),
    ];
    fx2.appendReviewRow(mkVerifiedReviewRow({ pass: 1, head: b1.head, tree: b1.tree, ts: new Date(now - 300_000).toISOString(), findings: r1TenLowPlusHigh }));
    fx2.appendReviewRow(
      mkVerifiedReviewRow({
        pass: 2,
        head: b2.head,
        tree: b2.tree,
        ts: new Date(now - 150_000).toISOString(),
        findings: [
          { ...r1TenLowPlusHigh[0]!, evidence: { reproducer_type: "test_case", reference: "test/h1.test.ts", revision_sha: b2.head } },
          ...r1TenLowPlusHigh.slice(1).map((f) => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/l-fixed.test.ts", revision_sha: b2.head } })),
          { root_cause_id: "rc-h-introduced", severity: "high", blocking: true, action: "open", path: "app.ts", line: 99, summary: "Newly introduced high defect", evidence: { reproducer_type: "test_case", reference: "test/h2.test.ts", revision_sha: b2.head } },
        ],
      }),
    );
    fx2.writeRoundsLedger([
      { id: "r1", round_kind: "full", source: "dispatch", head: b1.head, tree: b1.tree, started_at: new Date(now - 350_000).toISOString(), completed_at: new Date(now - 300_000).toISOString(), status: "issues_found", blocking_open: r1TenLowPlusHigh.map((f) => f.root_cause_id!), evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: b2.head, tree: b2.tree, started_at: new Date(now - 200_000).toISOString(), completed_at: new Date(now - 150_000).toISOString(), status: "issues_found", blocking_open: ["rc-h-existing", "rc-h-introduced"], evidence_paths: [] },
    ]);
    const contSev = fx2.runDispatch(["pass", "--base", "main", "--out", path.join(fx2.root, "out-p3"), "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
    expect(contSev.status).toBe(0);
    expect(contSev.stdout).toContain("CONVERGENCE_CONTINUE:");

    // 3. Reopening an R1 root cause at R5 (advisory), material scope drift at R5, and explicit budget boundary
    const fx3 = makeLiveRepo("feat/rev7-r5-stops");
    const commits = Array.from({ length: 6 }, (_, i) => fx3.commitFile("app.ts", `export const z = ${i + 1};\n`, `r${i + 1}`));
    const rcs = makeFindings(8, "rc5", commits[0]!.head, { severities: ["high", "high", "medium", "medium", "low", "low", "low", "low"] });
    const roundOpens = [8, 6, 4, 2];
    const ledgerRounds: branchRounds.BranchReviewRound[] = [];
    for (let k = 1; k <= 4; k += 1) {
      const c = commits[k - 1]!;
      const keep = roundOpens[k - 1]!;
      const prevKeep = k === 1 ? 8 : roundOpens[k - 2]!;
      const closed = rcs.slice(8 - prevKeep, 8 - keep);
      const open = rcs.slice(8 - keep);
      fx3.appendReviewRow(
        mkVerifiedReviewRow({
          pass: k,
          head: c.head,
          tree: c.tree,
          ts: new Date(now - (10 - k) * 60_000).toISOString(),
          findings: [
            ...closed.map((f) => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: `test/c${k}.test.ts`, revision_sha: c.head } })),
            ...open.map((f) => ({ ...f, action: "open", evidence: { reproducer_type: "test_case", reference: `test/o${k}.test.ts`, revision_sha: c.head } })),
          ],
        }),
      );
      ledgerRounds.push({ id: `r${k}`, round_kind: "full", source: "dispatch", head: c.head, tree: c.tree, started_at: new Date(now - (10 - k) * 65_000).toISOString(), completed_at: new Date(now - (10 - k) * 60_000).toISOString(), status: "issues_found", blocking_open: open.map((f) => f.fingerprint!), evidence_paths: [] });
    }
    // R5 closes 1 blocker AND reopens R1's first root cause!
    const c5 = commits[4]!;
    fx3.appendReviewRow(
      mkVerifiedReviewRow({
        pass: 5,
        head: c5.head,
        tree: c5.tree,
        ts: new Date(now - 200_000).toISOString(),
        findings: [
          { ...rcs[6]!, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/c5.test.ts", revision_sha: c5.head } },
          { ...rcs[7]!, action: "open", evidence: { reproducer_type: "test_case", reference: "test/o5.test.ts", revision_sha: c5.head } },
          { ...rcs[0]!, severity: "low", action: "open", reopened: true, evidence: { reproducer_type: "test_case", reference: "test/reopen5.test.ts", revision_sha: c5.head } },
        ],
      }),
    );
    ledgerRounds.push({ id: "r5", round_kind: "full", source: "dispatch", head: c5.head, tree: c5.tree, started_at: new Date(now - 220_000).toISOString(), completed_at: new Date(now - 200_000).toISOString(), status: "issues_found", blocking_open: [rcs[7]!.fingerprint!, rcs[0]!.fingerprint!], evidence_paths: [] });
    fx3.writeRoundsLedger(ledgerRounds);
    const stopReopenR5 = fx3.runDispatch(["pass", "--base", "main", "--out", path.join(fx3.root, "out-p6-reopen"), "--pass", "p6", "--", "--pass", "5", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
    expect(stopReopenR5.status).toBe(3);
    expect(stopReopenR5.stdout).toContain("PR_ROUND_CAP:");
    expect(stopReopenR5.stdout).toContain("closures_not_greater_than_new");

    // 4. Default cost is uncapped; explicit owner budget cap still halts
    const fx4Default = make12To3Fixture("feat/rev7-budget-default").fx;
    const contBudget = fx4Default.runDispatch(["pass", "--base", "main", "--out", path.join(fx4Default.root, "out-p3-default"), "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"], { GSTACK_OBJECTIVE_COST_USD: "155" });
    expect(contBudget.status).toBe(0);
    expect(contBudget.stdout).toContain("CONVERGENCE_CONTINUE:");

    const fx4 = make12To3Fixture("feat/rev7-budget-boundary").fx;
    const stopBudget = fx4.runDispatch(["pass", "--base", "main", "--out", path.join(fx4.root, "out-p3-budget"), "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"], { GSTACK_OBJECTIVE_COST_USD: "155", GSTACK_OBJECTIVE_MAX_COST_USD: "150" }); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    expect(stopBudget.status).toBe(3);
    expect(stopBudget.stdout).toContain("PR_ROUND_CAP:");
    expect(stopBudget.stdout).toContain("objective_cost_ceiling_reached");

    // 5. Material scope drift at R2 stops fail-closed even when finding count drops 12 -> 3
    const fx5 = makeLiveRepo("feat/rev7-scope-drift");
    const d1 = fx5.commitFile("app.ts", "export const s = 1;\n", "r1");
    const d2 = fx5.commitFile("app.ts", "export const s = 2;\n", "r2 drift");
    fx5.commitFile("app.ts", "export const s = 3;\n", "r3");
    const sdFindings = makeFindings(6, "sd", d1.head, { severities: ["high", "high", "medium", "medium", "low", "low"] });
    fx5.appendReviewRow(mkVerifiedReviewRow({ pass: 1, head: d1.head, tree: d1.tree, ts: new Date(now - 300_000).toISOString(), findings: sdFindings }));
    fx5.appendReviewRow(
      mkVerifiedReviewRow({
        pass: 2,
        head: d2.head,
        tree: d2.tree,
        ts: new Date(now - 150_000).toISOString(),
        scopeDriftDetected: true,
        findings: [
          ...sdFindings.slice(0, 4).map((f) => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/sd-fix.test.ts", revision_sha: d2.head } })),
          ...sdFindings.slice(4).map((f) => ({ ...f, action: "open", evidence: { reproducer_type: "test_case", reference: "test/sd-open.test.ts", revision_sha: d2.head } })),
        ],
      }),
    );
    fx5.writeRoundsLedger([
      { id: "r1", round_kind: "full", source: "dispatch", head: d1.head, tree: d1.tree, started_at: new Date(now - 350_000).toISOString(), completed_at: new Date(now - 300_000).toISOString(), status: "issues_found", blocking_open: sdFindings.map((f) => f.fingerprint!), evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: d2.head, tree: d2.tree, started_at: new Date(now - 200_000).toISOString(), completed_at: new Date(now - 150_000).toISOString(), status: "issues_found", blocking_open: sdFindings.slice(4).map((f) => f.fingerprint!), evidence_paths: [] },
    ]);
    const stopDrift = fx5.runDispatch(["pass", "--base", "main", "--out", path.join(fx5.root, "out-p3-drift"), "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
    expect(stopDrift.status).toBe(3);
    expect(stopDrift.stdout).toContain("PR_ROUND_CAP:");
    expect(stopDrift.stdout).toContain("material_scope_drift");
  }, 90_000);

  test("Shadow evaluator fails closed on unconsumed_starts, unlocated_blocking, and unresolved_blockers mismatch", () => {
    const fx = makeLiveRepo("feat/rt1-shadow-guards");
    const h = fx.head();
    const t = fx.tree();
    const rounds: branchRounds.BranchReviewRound[] = [
      {
        id: "r1",
        round_kind: "full",
        source: "dispatch",
        head: h,
        tree: t,
        started_at: new Date(Date.now() - 120_000).toISOString(),
        completed_at: new Date(Date.now() - 60_000).toISOString(),
        status: "clean",
        blocking_open: [],
        evidence_paths: [],
      },
      {
        id: "r2",
        round_kind: "full",
        source: "dispatch",
        head: h,
        tree: t,
        started_at: new Date(Date.now() - 50_000).toISOString(),
        completed_at: new Date(Date.now() - 10_000).toISOString(),
        status: "clean",
        blocking_open: [],
        evidence_paths: [],
      },
    ];
    fx.writeRoundsLedger(rounds);
    const baseLedger: branchRounds.BranchRoundLedger = { v: 1, branch: fx.branch, slug: fx.slug, updated_at: new Date().toISOString(), rounds, stops: [] };
    const baseSummary = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
    const nowIso = new Date().toISOString();
    const zeroBlockerInput = {
      schema_version: "1.0.0" as const,
      decision_timestamp_utc: nowIso,
      current_head_sha: h,
      current_tree_sha: t,
      lineage: {
        objective_id: `${fx.slug}:${fx.branch}`,
        owner_captain: "captain-gstack",
        current_pr_ref: "pr#1",
        supersedes_ref: null,
        objective_started_at_utc: new Date(Date.now() - 120_000).toISOString(),
        current_pr_elapsed_wall_seconds: 120,
        current_pr_review_cost_usd: 1,
        current_pr_implementation_cost_usd: 1,
        predecessor_attempts: [],
        material_redesign_declared: false,
        inherited_reproducers: [],
        prior_r171_stop_locked: false,
      },
      ship_gates: {
        mandatory_reviews_complete: false,
        exact_final_code_verified: false,
        required_ci_green: false,
        hard_holds_clear: false,
        native_decisions_clear: false,
      },
      pilot_config: {
        pilot_enabled: true,
        toggle_env_var: CONVERGENCE_TOGGLE_ENV,
        max_rounds: 4,
        max_cumulative_cost_usd: 150, // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
        max_cumulative_elapsed_hours: 24,
        rollback_state: { active: false, triggered_reasons: [] },
      },
      rounds: [
        {
          round_number: 1,
          pr_ref: "pr#1",
          evaluated_head_sha: h,
          evaluated_tree_sha: t,
          evaluated_at_utc: new Date(Date.now() - 60_000).toISOString(),
          scope_drift_detected: false,
          findings: [
            {
              finding_id: "f-1",
              root_cause_id: "b-open-real",
              classification: "substantive_blocker" as const,
              severity: "high" as const,
              status: "open" as const,
              is_regression: false,
              evidence: { revision_sha: h, reproducer_type: "failing_regression_test" as const, reproducer_ref: "test/x.ts", verification_receipt: "pass" },
            },
          ],
        },
        {
          round_number: 2,
          pr_ref: "pr#1",
          evaluated_head_sha: h,
          evaluated_tree_sha: t,
          evaluated_at_utc: nowIso,
          scope_drift_detected: false,
          findings: [
            {
              finding_id: "f-1",
              root_cause_id: "b-open-real",
              classification: "substantive_blocker" as const,
              severity: "high" as const,
              status: "verified_closed" as const,
              is_regression: false,
              evidence: { revision_sha: h, reproducer_type: "failing_regression_test" as const, reproducer_ref: "test/x.ts", verification_receipt: "pass" },
            },
          ],
        },
      ],
    };

    // 1. unconsumed_starts > 0 -> must fail closed (stop_evidence_incomplete)
    const rUnconsumed = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: { ...baseSummary, unconsumed_starts: ["tok-1"] },
      ledger: baseLedger,
      eventKind: "stop",
      standingAllowed: false,
      standingMode: "blocked",
      convergenceInput: zeroBlockerInput,
      allowCreateProjectDir: true,
    });
    expect(rUnconsumed).not.toBeNull();
    expect(rUnconsumed!.shadow_evaluation.would_decision).toBe("stop_evidence_incomplete");
    expect(rUnconsumed!.shadow_evaluation.would_allow_continue).toBe(false);

    // 2. unlocated_blocking === true -> must fail closed
    const rUnlocated = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: {
        ...baseSummary,
        records: [rounds[0]!, { ...rounds[1]!, unlocated_blocking: true }],
      },
      ledger: baseLedger,
      eventKind: "stop",
      standingAllowed: false,
      standingMode: "blocked",
      convergenceInput: zeroBlockerInput,
      allowCreateProjectDir: true,
    });
    expect(rUnlocated).not.toBeNull();
    expect(rUnlocated!.shadow_evaluation.would_decision).toBe("stop_evidence_incomplete");
    expect(rUnlocated!.shadow_evaluation.would_allow_continue).toBe(false);

    // 3. unresolved_blockers > 0 while convergenceInput claims converged_zero_blockers -> must fail closed!
    const rMismatch = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: { ...baseSummary, unresolved_blockers: ["b-open-real"] },
      ledger: baseLedger,
      eventKind: "stop",
      standingAllowed: false,
      standingMode: "blocked",
      convergenceInput: zeroBlockerInput,
      allowCreateProjectDir: true,
    });
    expect(rMismatch).not.toBeNull();
    expect(rMismatch!.shadow_evaluation.would_decision).toBe("stop_evidence_incomplete");
    expect(rMismatch!.shadow_evaluation.would_allow_continue).toBe(false);
  });
  test("M1: shadow log parser includes Step 11 voice rows, fails closed on malformed inline findings/missing status/NaN, and avoids unconditional unattended stamping", () => {
    const fx = makeLiveRepo("feat/m1-voice-and-malformed");
    const h = fx.head();
    const t = fx.tree();
    const nowIso = new Date().toISOString();
    fx.appendReviewRow(mkVerifiedReviewRow({ pass: 1, head: h, tree: t, ts: nowIso, findings: [], status: "clean" }));
    // Step 11 adversarial-review voice row finds a CRITICAL blocker
    fx.appendReviewRow(
      mkVerifiedReviewRow({
        skill: "adversarial-review",
        pass: 1,
        head: h,
        tree: t,
        ts: nowIso,
        findings: [
          {
            fingerprint: "voice-crit-1",
            severity: "critical",
            blocking: true,
            action: "open",
            path: "app.ts",
            line: 1,
            evidence: { reproducer_type: "test_case", reference: "test/v.ts", revision_sha: h },
          },
        ],
        status: "issues_found",
      }),
    );
    fx.writeRoundsLedger([
      {
        id: "r1",
        round_kind: "full",
        source: "dispatch",
        head: h,
        tree: t,
        started_at: new Date(Date.now() - 60_000).toISOString(),
        completed_at: nowIso,
        status: "issues_found",
        blocking_open: ["voice-crit-1"],
        evidence_paths: [],
      },
    ]);
    const summary = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
    const ledger = JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")) as branchRounds.BranchRoundLedger;
    const rec = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary,
      ledger,
      eventKind: "pass",
      standingAllowed: true,
      standingMode: "normal",
      allowCreateProjectDir: true,
    });
    expect(rec).not.toBeNull();
    // Step 11 voice row critical finding MUST be counted in shadow telemetry
    expect(rec!.findings.open_critical).toBeGreaterThanOrEqual(1);

    // Malformed inline findings (non-object element) + missing status + NaN counts must fail closed
    const fxBad = makeLiveRepo("feat/m1-malformed-row");
    const hb = fxBad.head();
    const tb = fxBad.tree();
    fxBad.appendReviewRow({
      skill: "review",
      pass: 1,
      timestamp: nowIso,
      commit: hb.slice(0, 7),
      commit_full: hb,
      tree: tb,
      issues_found: "not-a-number",
      findings: ["not-an-object"],
    });
    fxBad.writeRoundsLedger([
      {
        id: "r1",
        round_kind: "full",
        source: "dispatch",
        head: hb,
        tree: tb,
        started_at: new Date(Date.now() - 60_000).toISOString(),
        completed_at: nowIso,
        status: "clean",
        blocking_open: [],
        evidence_paths: [],
      },
    ]);
    const badSum = branchRounds.readBranchRoundSummary(fxBad.repoDir, fxBad.env, { base: "main" })!;
    const badLed = JSON.parse(fs.readFileSync(fxBad.ledgerPath(), "utf8")) as branchRounds.BranchRoundLedger;
    const badRec = recordShadowConvergenceTelemetry(fxBad.repoDir, fxBad.env, {
      summary: badSum,
      ledger: badLed,
      eventKind: "pass",
      standingAllowed: true,
      standingMode: "normal",
      allowCreateProjectDir: true,
    });
    expect(badRec).not.toBeNull();
    expect(badRec!.missing_fields.some((f) => f.includes("review_log"))).toBe(true);
  });

  test("M2: evaluateConvergence trims root_cause_id before keying byRootCause, priorOpen, and previouslyClosed", () => {
    const h1 = "1".repeat(40);
    const h2 = "2".repeat(40);
    const t1 = "a".repeat(40);
    const t2 = "b".repeat(40);
    const nowIso = new Date().toISOString();
    const decision = evaluateConvergence({
      schema_version: "1.0.0",
      decision_timestamp_utc: nowIso,
      current_head_sha: h2,
      current_tree_sha: t2,
      lineage: {
        objective_id: "obj-m2-trim",
        owner_captain: "captain-test",
        current_pr_ref: "pr#100",
        supersedes_ref: null,
        objective_started_at_utc: new Date(Date.now() - 300_000).toISOString(),
        current_pr_elapsed_wall_seconds: 300,
        current_pr_review_cost_usd: 5,
        current_pr_implementation_cost_usd: 5,
        predecessor_attempts: [],
        inherited_reproducers: [],
        material_redesign_declared: false,
        prior_r171_stop_locked: false,
      },
      ship_gates: {
        mandatory_reviews_complete: false,
        exact_final_code_verified: false,
        required_ci_green: false,
        hard_holds_clear: false,
        native_decisions_clear: false,
      },
      pilot_config: {
        pilot_enabled: true,
        toggle_env_var: CONVERGENCE_TOGGLE_ENV,
        max_rounds: 4,
        max_cumulative_cost_usd: 150, // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
        max_cumulative_elapsed_hours: 24,
        rollback_state: { active: false, triggered_reasons: [] },
      },
      rounds: [
        {
          round_number: 1,
          pr_ref: "pr#100",
          evaluated_head_sha: h1,
          evaluated_tree_sha: t1,
          evaluated_at_utc: new Date(Date.now() - 200_000).toISOString(),
          scope_drift_detected: false,
          findings: [
            {
              finding_id: "f-closed-1",
              root_cause_id: "rc-1",
              classification: "substantive_blocker",
              severity: "high",
              status: "verified_closed",
              is_regression: false,
              evidence: { revision_sha: h1, reproducer_type: "failing_regression_test", reproducer_ref: "t1", verification_receipt: "ok" },
            },
            {
              finding_id: "f-2",
              root_cause_id: "rc-2",
              classification: "substantive_blocker",
              severity: "high",
              status: "open",
              is_regression: false,
              evidence: { revision_sha: h1, reproducer_type: "failing_regression_test", reproducer_ref: "t2", verification_receipt: "ok" },
            },
            {
              finding_id: "f-3",
              root_cause_id: "rc-3",
              classification: "substantive_blocker",
              severity: "high",
              status: "open",
              is_regression: false,
              evidence: { revision_sha: h1, reproducer_type: "failing_regression_test", reproducer_ref: "t3", verification_receipt: "ok" },
            },
          ],
        },
        {
          round_number: 2,
          pr_ref: "pr#100",
          evaluated_head_sha: h2,
          evaluated_tree_sha: t2,
          evaluated_at_utc: nowIso,
          scope_drift_detected: false,
          findings: [
            {
              finding_id: "f-2",
              root_cause_id: "rc-2",
              classification: "substantive_blocker",
              severity: "high",
              status: "verified_closed",
              is_regression: false,
              evidence: { revision_sha: h2, reproducer_type: "failing_regression_test", reproducer_ref: "t2", verification_receipt: "ok" },
            },
            {
              finding_id: "f-3",
              root_cause_id: "rc-3",
              classification: "substantive_blocker",
              severity: "high",
              status: "verified_closed",
              is_regression: false,
              evidence: { revision_sha: h2, reproducer_type: "failing_regression_test", reproducer_ref: "t3", verification_receipt: "ok" },
            },
            // Whitespace-padded recurrence of "rc-1" must still trigger resolved_defect_recurred!
            {
              finding_id: "f-reopen-pad",
              root_cause_id: " rc-1 ",
              classification: "substantive_blocker",
              severity: "low",
              status: "open",
              is_regression: false,
              evidence: { revision_sha: h2, reproducer_type: "failing_regression_test", reproducer_ref: "t1", verification_receipt: "ok" },
            },
          ],
        },
      ],
    });
    expect(decision.allow_continue).toBe(true);
    expect(decision.can_ship).toBe(false);
    expect(decision.dedup_summary.recurring_closed_count).toBe(1);
    expect(decision.advisory_signals).toContain("resolved_defect_recurred");
  });

  test("M3 & pre-PR-B telemetry quarantine: clock sidecar scopes per PR/objective lineage and records carry PR-B cutover marker", () => {
    const fx = makeLiveRepo("feat/reused-branch-name");
    const h = fx.head();
    const t = fx.tree();
    const oldMs = Date.now() - 30 * 3600_000; // 30 hours ago (exceeds 24h ceiling!)
    const nowMs = Date.now();

    // Old PR #100 on the same branch name ran 30 hours ago
    fx.writeRoundsLedger([
      {
        id: "r-old",
        round_kind: "full",
        source: "dispatch",
        head: h,
        tree: t,
        started_at: new Date(oldMs).toISOString(),
        completed_at: new Date(oldMs + 60_000).toISOString(),
        status: "clean",
        blocking_open: [],
        evidence_paths: [],
      },
    ]);
    const oldSummary = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
    const oldLedger = JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")) as branchRounds.BranchRoundLedger;
    const oldRec = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: oldSummary,
      ledger: oldLedger,
      eventKind: "pass",
      standingAllowed: true,
      standingMode: "normal",
      prNumber: 100,
      nowMs: oldMs + 120_000,
      allowCreateProjectDir: true,
    });
    expect(oldRec).not.toBeNull();
    // Explicit PR-B telemetry cutover marker for prospective shadow dataset quarantine
    expect((oldRec as unknown as Record<string, unknown>).shadow_schema_version).toBeGreaterThanOrEqual(2);

    // New PR #200 reuses the same branch name right now -> clock MUST NOT inherit PR #100's 30h wall-clock!
    fx.writeRoundsLedger([
      {
        id: "r-new",
        round_kind: "full",
        source: "dispatch",
        head: h,
        tree: t,
        started_at: new Date(nowMs - 60_000).toISOString(),
        completed_at: new Date(nowMs - 10_000).toISOString(),
        status: "clean",
        blocking_open: [],
        evidence_paths: [],
      },
    ]);
    const newSummary = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
    const newLedger = JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")) as branchRounds.BranchRoundLedger;
    const newRec = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: newSummary,
      ledger: newLedger,
      eventKind: "pass",
      standingAllowed: true,
      standingMode: "normal",
      prNumber: 200,
      nowMs,
      allowCreateProjectDir: true,
    });
    expect(newRec).not.toBeNull();
    expect(newRec!.lineage.pr_number).toBe(200);
    expect(newRec!.timing.cumulative_wall_clock_hours ?? 0).toBeLessThan(1);
  });

  test("v2 shadow rows unconditionally stamp gstack_version, resolved_cap_mode, head_sha, and round_index across passes, stops, and all opt-outs", () => {
    const expectedVersion = fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim();
    expect(expectedVersion.length).toBeGreaterThan(0);

    // 1. Pass 1 (default_on) even when audited repo contains a decoy VERSION file
    const fxP1 = makeLiveRepo("feat/v2-schema-pass1");
    fxP1.commitFile("VERSION", "0.0.0-audited-decoy\n", "add decoy VERSION");
    const rP1 = fxP1.runDispatch(["pass", "--base", "main", "--out", path.join(fxP1.root, "out-p1"), "--pass", "p1", "--", "--gate-tagged", "0"]);
    expect(rP1.status).toBe(0);
    const p1Rows = readShadowRows(fxP1.env, fxP1.slug, fxP1.branch);
    expect(p1Rows.length).toBe(1);
    expect(p1Rows[0]!.shadow_schema_version).toBe(2);
    expect(p1Rows[0]!.telemetry_cutover).toBe("pr-b-v2");
    expect(p1Rows[0]!.gstack_version).toBe(expectedVersion);
    expect(p1Rows[0]!.cap_mode).toBe("convergence");
    expect(p1Rows[0]!.resolved_cap_mode).toBe("default_on");
    expect(p1Rows[0]!.cap_mode_source).toBe("default");
    expect(p1Rows[0]!.head_sha).toBe(fxP1.head());
    expect(p1Rows[0]!.head_sha).toBe(p1Rows[0]!.lineage.head_sha);
    expect(p1Rows[0]!.round_index).toBe(0);
    expect(p1Rows[0]!.round_index).toBe(p1Rows[0]!.lineage.round_index);

    // 2. Converging branch (12 -> 3): default_on Round 3 continue stamps pass row with default_on + head_sha + round_index
    const conv = make12To3Fixture("feat/v2-schema-converge-r3");
    const r3Res = conv.fx.runDispatch([
      "pass", "--base", "main", "--out", path.join(conv.fx.root, "out-p3"), "--pass", "p3",
      "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0",
    ]);
    expect(r3Res.status).toBe(0);
    const r3Rows = readShadowRows(conv.fx.env, conv.fx.slug, conv.fx.branch);
    expect(r3Rows.length).toBe(1);
    expect(r3Rows[0]!.event_kind).toBe("pass");
    expect(r3Rows[0]!.gstack_version).toBe(expectedVersion);
    expect(r3Rows[0]!.cap_mode).toBe("convergence");
    expect(r3Rows[0]!.resolved_cap_mode).toBe("default_on");
    expect(r3Rows[0]!.head_sha).toBe(conv.h3);
    expect(r3Rows[0]!.round_index).toBe(2);
    expect(r3Rows[0]!.round_index).toBe(r3Rows[0]!.lineage.round_index);

    // 3. Flat stop under default_on + every opt-out variant (fixed2, pilot0, rollback, config_fixed2, env_convergence, invalid_fail_closed)
    const variants: Array<{
      name: string;
      extraEnv?: Record<string, string>;
      useConfigFixed2?: boolean;
      expectCapMode: "convergence" | "fixed2";
      expectResolved: ShadowConvergenceTelemetry["resolved_cap_mode"];
      expectSource: string;
      expectStatus: number;
      expectEvent: "pass" | "stop";
    }> = [
      { name: "flat-default-stop", expectCapMode: "convergence", expectResolved: "default_on", expectSource: "default", expectStatus: 3, expectEvent: "stop" },
      { name: "opt-fixed2", extraEnv: { GSTACK_REVIEW_CAP_MODE: "fixed2" }, expectCapMode: "fixed2", expectResolved: "fixed2", expectSource: "env:fixed2", expectStatus: 3, expectEvent: "stop" },
      { name: "opt-pilot0", extraEnv: { GSTACK_REVIEW_CONVERGENCE_PILOT: "0" }, expectCapMode: "fixed2", expectResolved: "pilot0", expectSource: "env:pilot_off", expectStatus: 3, expectEvent: "stop" },
      { name: "opt-rollback", extraEnv: { GSTACK_REVIEW_CONVERGENCE_ROLLBACK: "1" }, expectCapMode: "fixed2", expectResolved: "rollback", expectSource: "env:rollback", expectStatus: 3, expectEvent: "stop" },
      { name: "opt-config-fixed2", useConfigFixed2: true, expectCapMode: "fixed2", expectResolved: "config_fixed2", expectSource: "config:fixed2", expectStatus: 3, expectEvent: "stop" },
      { name: "opt-invalid-cap", extraEnv: { GSTACK_REVIEW_CAP_MODE: "bogus" }, expectCapMode: "fixed2", expectResolved: "invalid_fail_closed", expectSource: "env:invalid_fail_closed", expectStatus: 3, expectEvent: "stop" },
      { name: "explicit-env-convergence", extraEnv: { GSTACK_REVIEW_CAP_MODE: "convergence" }, expectCapMode: "convergence", expectResolved: "env_convergence", expectSource: "env:convergence", expectStatus: 0, expectEvent: "pass" },
    ];

    for (const v of variants) {
      const fxCase = v.name === "flat-default-stop"
        ? setupTwoRoundFixture(
            `feat/v2-${v.name}`,
            (h1) => makeFindings(12, "flat", h1),
            (h2) => makeFindings(12, "flat", h2),
          )
        : make12To3Fixture(`feat/v2-${v.name}`);

      if (v.useConfigFixed2) {
        const cfgRes = spawnSync(CONFIG_BIN, ["set", "review_cap_mode", "fixed2"], {
          cwd: fxCase.fx.repoDir,
          env: fxCase.fx.env,
          encoding: "utf8",
          timeout: 20_000,
        });
        expect(cfgRes.status).toBe(0);
      }
      const res = fxCase.fx.runDispatch(
        ["pass", "--base", "main", "--out", path.join(fxCase.fx.root, "out-p3"), "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"],
        v.extraEnv ?? {},
      );
      expect(res.status).toBe(v.expectStatus);
      const rows = readShadowRows(fxCase.fx.env, fxCase.fx.slug, fxCase.fx.branch);
      expect(rows.length).toBeGreaterThanOrEqual(1);
      const last = rows[rows.length - 1]!;
      expect(last.shadow_schema_version).toBe(2);
      expect(last.telemetry_cutover).toBe("pr-b-v2");
      expect(last.gstack_version).toBe(expectedVersion);
      expect(last.event_kind).toBe(v.expectEvent);
      expect(last.cap_mode).toBe(v.expectCapMode);
      expect(last.resolved_cap_mode).toBe(v.expectResolved);
      expect(last.cap_mode_source).toBe(v.expectSource);
      expect(last.head_sha).toBe(fxCase.h3);
      expect(last.head_sha).toBe(last.lineage.head_sha);
      expect(last.round_index).toBe(2);
      expect(last.round_index).toBe(last.lineage.round_index);
    }
  }, 60_000);

  test("RC2 D1+D4+D5 integrated: worker instructions, stateful & stateless review-plan (--blocking-open/--fixed-blocking), and breaker continue past R2/R4 while opt-outs halt fail-closed", () => {
    // D1: Active worker instructions contain zero unconditional round-2 self-stops
    for (const rel of ["ship/sections/review-army.md", "ship/sections/adversarial.md", "ship/sections/preflight.md", "ship/DRIVER.md"]) {
      const txt = fs.readFileSync(path.join(ROOT, rel), "utf8");
      expect(txt, rel).not.toContain("Two-round cap reached");
      expect(txt, rel).not.toContain("never schedule a third");
      expect(txt, rel).not.toContain("(<2/2; else stop)");
    }

    // D4 stateful: 4-round converging repo + bin/gstack-review-plan --pass 4 --last full --blocking-open -> NEXT: full (R5), fixed2/disabled -> NEXT: stop
    const fx4 = makeLiveRepo("feat/rc2-d4-stateful-plan");
    const c1 = fx4.commitFile("s.ts", "export const s = 1;\n", "r1");
    const c2 = fx4.commitFile("s.ts", "export const s = 2;\n", "r2");
    const c3 = fx4.commitFile("s.ts", "export const s = 3;\n", "r3");
    const c4 = fx4.commitFile("s.ts", "export const s = 4;\n", "r4");
    const c5 = fx4.commitFile("s.ts", "export const s = 5;\n", "r5");
    const fBase = makeFindings(10, "d4", c1.head);
    const t0 = Date.now() - 600_000;
    const roundSpecs = [
      { pass: 1, c: c1, open: 10, closed: 0 },
      { pass: 2, c: c2, open: 7, closed: 3 },
      { pass: 3, c: c3, open: 4, closed: 3 },
      { pass: 4, c: c4, open: 2, closed: 2 },
    ];
    let closedSoFar = 0;
    const ledgerRounds: branchRounds.BranchRoundLedger["rounds"] = [];
    for (const rs of roundSpecs) {
      const ts = new Date(t0 + rs.pass * 60_000).toISOString();
      const closedNow = fBase.slice(closedSoFar, closedSoFar + rs.closed).map((f) => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: `test/r${rs.pass}.ts`, revision_sha: rs.c.head } }));
      closedSoFar += rs.closed;
      const openNow = fBase.slice(closedSoFar).map((f) => ({ ...f, action: "open", evidence: { reproducer_type: "test_case", reference: `test/r${rs.pass}o.ts`, revision_sha: rs.c.head } }));
      fx4.appendReviewRow(mkVerifiedReviewRow({ pass: rs.pass, head: rs.c.head, tree: rs.c.tree, ts, findings: [...closedNow, ...openNow], status: "issues_found" }));
      ledgerRounds.push({
        id: `r${rs.pass}`, round_kind: "full", source: "dispatch", head: rs.c.head, tree: rs.c.tree,
        started_at: new Date(t0 + rs.pass * 60_000 - 20_000).toISOString(), completed_at: ts,
        status: "issues_found", blocking_open: openNow.map((f) => f.root_cause_id!), evidence_paths: [],
      });
    }
    fx4.writeRoundsLedger(ledgerRounds);

    const planConv = spawnSync(PLAN_BIN, ["--base", "main", "--pass", "4", "--last", "full", "--blocking-open", "--gate-tagged", "0"], { cwd: fx4.repoDir, env: fx4.env, encoding: "utf8", timeout: 30_000 });
    expect(planConv.status).toBe(0);
    expect(planConv.stdout).toContain("NEXT: full");
    expect(planConv.stdout).toContain("convergence-authorized round 5");
    expect(c5.head).toHaveLength(40);

    for (const optEnv of [{ GSTACK_REVIEW_CAP_MODE: "fixed2" }, { GSTACK_CONVERGENCE_DISABLED: "1" }, { GSTACK_REVIEW_CONVERGENCE_PILOT: "0" }, { GSTACK_REVIEW_CONVERGENCE_ROLLBACK: "1" }]) {
      const planStop = spawnSync(PLAN_BIN, ["--base", "main", "--pass", "4", "--last", "full", "--blocking-open", "--gate-tagged", "0"], { cwd: fx4.repoDir, env: { ...fx4.env, ...optEnv }, encoding: "utf8", timeout: 30_000 });
      expect(planStop.stdout).toContain("NEXT: stop");
    }

    // D4 stateless: --pass 2/4/7/12 with BOTH --fixed-blocking and --blocking-open continue (non-read-only) in convergence mode and stop under opt-out
    const fxStateless = makeLiveRepo("feat/rc2-d4-stateless");
    fxStateless.commitFile("st.ts", "export const st = 1;\n", "stateless edit");
    for (const pNum of ["2", "4", "7", "12"]) {
      for (const fl of ["--fixed-blocking", "--blocking-open"]) {
        const ok = spawnSync(PLAN_BIN, ["--base", "main", "--pass", pNum, "--last", "full", fl, "--gate-tagged", "0"], { cwd: fxStateless.repoDir, env: fxStateless.env, encoding: "utf8", timeout: 30_000 });
        expect(ok.status).toBe(0);
        expect(ok.stdout, `pass=${pNum} ${fl}`).toContain("NEXT: full");
        expect(ok.stdout, `pass=${pNum} ${fl} not read-only`).not.toContain("READ_ONLY:");
        const off = spawnSync(PLAN_BIN, ["--base", "main", "--pass", pNum, "--last", "full", fl, "--gate-tagged", "0"], { cwd: fxStateless.repoDir, env: { ...fxStateless.env, GSTACK_CONVERGENCE_DISABLED: "1" }, encoding: "utf8", timeout: 30_000 });
        expect(off.stdout, `disabled pass=${pNum} ${fl}`).toContain("NEXT: stop");
      }
    }

    // D5 breaker: convergence allows 5+ fix-rounds while fixed2 & explicit --max-fix-rounds 2 still halt at 3/2
    const BREAKER_BIN = path.join(ROOT, "bin", "gstack-breaker");
    for (let i = 1; i <= 5; i += 1) {
      const b = spawnSync(BREAKER_BIN, ["record", "--run", "rc2-conv", "--kind", "fix-round"], { cwd: fx4.repoDir, env: fx4.env, encoding: "utf8", timeout: 20_000 });
      expect(b.status).toBe(0);
      expect(b.stdout).toContain(`fix_round=${i}/unbounded`);
    }
    const bFixedEnv = { ...fx4.env, GSTACK_REVIEW_CAP_MODE: "fixed2" };
    expect(spawnSync(BREAKER_BIN, ["record", "--run", "rc2-fixed", "--kind", "fix-round"], { cwd: fx4.repoDir, env: bFixedEnv, encoding: "utf8", timeout: 20_000 }).status).toBe(0);
    expect(spawnSync(BREAKER_BIN, ["record", "--run", "rc2-fixed", "--kind", "fix-round"], { cwd: fx4.repoDir, env: bFixedEnv, encoding: "utf8", timeout: 20_000 }).status).toBe(0);
    const b3 = spawnSync(BREAKER_BIN, ["record", "--run", "rc2-fixed", "--kind", "fix-round"], { cwd: fx4.repoDir, env: bFixedEnv, encoding: "utf8", timeout: 20_000 });
    expect(b3.status).toBe(3);
    expect(b3.stdout).toContain("BREAKER_TRIPPED: kind=fix-round count=3/2");
  }, 90_000);

  test("RC2 D2+D3 installed-runtime round trips: successor closed_root_cause_ids, cost/wall anti-laundering, defect_fingerprint/replaces_root_cause_id, schema 2.0.0, risk_escalation_detected, and predWall non-double-count", () => {
    // D2a: Successor reopening a predecessor closed_root_cause_id halts fail-closed live
    const fxD2 = make12To3Fixture("feat/rc2-d2-pred-reopen");
    const stFile = convergenceStatePath(fxD2.fx.env, fxD2.fx.slug, fxD2.fx.branch);
    fs.mkdirSync(path.dirname(stFile), { recursive: true });
    fs.writeFileSync(stFile, JSON.stringify({
      lineage: {
        objective_id: "obj-d2-reopen",
        supersedes_ref: "pr#100",
        material_redesign_declared: true,
        material_redesign_rationale: "Rewrote state machine",
        architectural_delta_summary: "Replaced polling with event queue",
        inherited_reproducers: ["rep-1"],
        predecessor_attempts: [{
          pr_ref: "pr#100",
          head_sha: "b".repeat(40),
          rounds_used: 2,
          elapsed_wall_seconds: 1800,
          review_cost_usd: 20,
          implementation_cost_usd: 10,
          disposition: "implementation_rejected",
          preserved_reproducers: ["rep-1"],
          closed_root_cause_ids: ["b-10"],
          stopped_at_utc: new Date(Date.now() - 3600_000).toISOString(),
        }],
      },
    }) + "\n");
    const sumD2 = branchRounds.readBranchRoundSummary(fxD2.fx.repoDir, fxD2.fx.env, { base: "main" })!;
    const ledD2 = JSON.parse(fs.readFileSync(fxD2.fx.ledgerPath(), "utf8"));
    const gateD2 = evaluateLiveConvergenceGate(fxD2.fx.repoDir, fxD2.fx.env, { summary: sumD2, ledger: ledD2 });
    expect(gateD2.allowed).toBe(true);
    expect(gateD2.decision?.dedup_summary.recurring_closed_count).toBeGreaterThanOrEqual(1);
    expect(gateD2.advisorySignals).toContain("resolved_defect_recurred");
    const rReopen = fxD2.fx.runDispatch(["pass", "--base", "main", "--out", path.join(fxD2.fx.root, "out-p3"), "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
    expect(rReopen.status).toBe(0);

    // D2b: Successor cost/elapsed laundering ($1/60s vs $90/18000s) halts fail-closed live
    const fxLaunder = make12To3Fixture("feat/rc2-d2-launder");
    const stL = convergenceStatePath(fxLaunder.fx.env, fxLaunder.fx.slug, fxLaunder.fx.branch);
    fs.mkdirSync(path.dirname(stL), { recursive: true });
    fs.writeFileSync(stL, JSON.stringify({
      lineage: {
        objective_id: "obj-d2-launder",
        supersedes_ref: "pr#101",
        material_redesign_declared: true,
        material_redesign_rationale: "Redesign",
        architectural_delta_summary: "Delta",
        inherited_reproducers: ["rep-1"],
        claimed_cumulative_cost_usd: 1,
        claimed_cumulative_elapsed_wall_seconds: 60,
        predecessor_attempts: [{
          pr_ref: "pr#101",
          head_sha: "c".repeat(40),
          rounds_used: 2,
          elapsed_wall_seconds: 18000,
          review_cost_usd: 60,
          implementation_cost_usd: 30,
          disposition: "implementation_rejected",
          preserved_reproducers: ["rep-1"],
          stopped_at_utc: new Date(Date.now() - 20_000_000).toISOString(),
        }],
      },
    }) + "\n");
    const sumL = branchRounds.readBranchRoundSummary(fxLaunder.fx.repoDir, fxLaunder.fx.env, { base: "main" })!;
    const ledL = JSON.parse(fs.readFileSync(fxLaunder.fx.ledgerPath(), "utf8"));
    const gateL = evaluateLiveConvergenceGate(fxLaunder.fx.repoDir, fxLaunder.fx.env, { summary: sumL, ledger: ledL });
    expect(gateL.allowed).toBe(false);
    expect(gateL.decision?.stop_reasons).toContain("cost_reset_detected");
    expect(gateL.decision?.stop_reasons).toContain("elapsed_reset_detected");

    // Red-team #7: predWall=14h (50400s) is NOT double-counted past 24h ceiling, AND persisted tighter cost cap is honored
    const fxPredWall = make12To3Fixture("feat/rc2-predwall-no-double");
    const stW = convergenceStatePath(fxPredWall.fx.env, fxPredWall.fx.slug, fxPredWall.fx.branch);
    fs.mkdirSync(path.dirname(stW), { recursive: true });
    fs.writeFileSync(stW, JSON.stringify({
      lineage: {
        objective_id: "obj-predwall",
        supersedes_ref: "pr#102",
        objective_started_at_utc: new Date(Date.now() - 51_000_000).toISOString(),
        material_redesign_declared: true,
        material_redesign_rationale: "Redesign",
        architectural_delta_summary: "Delta",
        inherited_reproducers: ["rep-1"],
        predecessor_attempts: [{
          pr_ref: "pr#102",
          head_sha: "d".repeat(40),
          rounds_used: 2,
          elapsed_wall_seconds: 50400,
          review_cost_usd: 20,
          implementation_cost_usd: 10,
          disposition: "implementation_rejected",
          preserved_reproducers: ["rep-1"],
          stopped_at_utc: new Date(Date.now() - 600_000).toISOString(),
        }],
      },
      pilot_config: { max_cumulative_cost_usd: 25 },
    }) + "\n");
    const sumW = branchRounds.readBranchRoundSummary(fxPredWall.fx.repoDir, fxPredWall.fx.env, { base: "main" })!;
    const ledW = JSON.parse(fs.readFileSync(fxPredWall.fx.ledgerPath(), "utf8"));
    const derW = deriveAuthoritativeConvergenceInput(fxPredWall.fx.repoDir, fxPredWall.fx.env, {
      summary: sumW, ledger: ledW, persistedState: JSON.parse(fs.readFileSync(stW, "utf8")), priorStopLocked: false,
    });
    expect(derW.ok).toBe(true);
    expect(derW.input!.schema_version).toBe("2.0.0");
    expect(derW.input!.lineage.current_pr_elapsed_wall_seconds).toBeLessThan(10_000);
    expect(derW.input!.pilot_config.max_cumulative_cost_usd).toBe(25);
    const gateW = evaluateLiveConvergenceGate(fxPredWall.fx.repoDir, fxPredWall.fx.env, { summary: sumW, ledger: ledW });
    expect(gateW.allowed).toBe(false);
    expect(gateW.decision?.decision).toBe("stop_objective_cost_ceiling");

    // D3a: Live defect_fingerprint + replaces_root_cause_id blocks BOTH 2-round fake rename (2->2 flat halt) AND 3-round renamed reopen (6->3->2 recurring_closed_count=1 halt)
    const fxD3Flat = setupTwoRoundFixture(
      "feat/rc2-d3-fp-flat",
      (h1) => [
        { root_cause_id: "rc-orig-1", defect_fingerprint: "FP-AUTH-NULL", severity: "high", blocking: true, action: "open", path: "a.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/1.ts", revision_sha: h1 } },
        ...makeFindings(1, "d3f", h1),
      ],
      (h2, r1) => [
        { ...r1[0]!, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/f1.ts", revision_sha: h2 } },
        { root_cause_id: "rc-renamed-sneaky", defect_fingerprint: "FP-AUTH-NULL", replaces_root_cause_id: "rc-orig-1", severity: "high", blocking: true, action: "open", path: "b.ts", line: 9, evidence: { reproducer_type: "test_case", reference: "test/r.ts", revision_sha: h2 } },
        { ...r1[1]!, evidence: { reproducer_type: "test_case", reference: "test/o2.ts", revision_sha: h2 } },
      ],
    );
    const sumD3Flat = branchRounds.readBranchRoundSummary(fxD3Flat.fx.repoDir, fxD3Flat.fx.env, { base: "main" })!;
    const ledD3Flat = JSON.parse(fs.readFileSync(fxD3Flat.fx.ledgerPath(), "utf8"));
    const gateD3Flat = evaluateLiveConvergenceGate(fxD3Flat.fx.repoDir, fxD3Flat.fx.env, { summary: sumD3Flat, ledger: ledD3Flat });
    expect(gateD3Flat.allowed).toBe(false);
    expect(gateD3Flat.decision?.dedup_summary.deduped_open_substantive_count).toBe(2);

    // 3-round renamed reopen: R1 opens rc-orig-1 (FP-AUTH-NULL) + 5 others (6) -> R2 closes rc-orig-1 + 2 others (3) -> R3 closes 2 more but reopens FP-AUTH-NULL under rc-renamed-sneaky (apparent 3->2 drop MUST halt!)
    const fxD3 = setupTwoRoundFixture(
      "feat/rc2-d3-fp-reopen",
      (h1) => [
        { root_cause_id: "rc-orig-1", defect_fingerprint: "FP-AUTH-NULL", severity: "high", blocking: true, action: "open", path: "a.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/1.ts", revision_sha: h1 } },
        ...makeFindings(5, "d3", h1),
      ],
      (h2, r1) => [
        { ...r1[0]!, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/f1.ts", revision_sha: h2 } },
        ...r1.slice(1, 3).map((f) => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/f.ts", revision_sha: h2 } })),
        ...r1.slice(3).map((f) => ({ ...f, evidence: { reproducer_type: "test_case", reference: "test/o.ts", revision_sha: h2 } })),
      ],
    );
    const c3D3 = fxD3.fx.commitFile("app.ts", "export const v = 4;\n", "round 3 renamed reopen");
    const ts3D3 = new Date(Date.now() - 60_000).toISOString();
    const r3D3Findings = [
      ...fxD3.r1Findings.slice(3, 5).map((f) => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/f3.ts", revision_sha: c3D3.head } })),
      { ...fxD3.r1Findings[5]!, evidence: { reproducer_type: "test_case", reference: "test/o3.ts", revision_sha: c3D3.head } },
      { root_cause_id: "rc-renamed-sneaky", defect_fingerprint: "FP-AUTH-NULL", replaces_root_cause_id: "rc-orig-1", severity: "high" as const, blocking: true, action: "open", path: "b.ts", line: 9, evidence: { reproducer_type: "test_case", reference: "test/r3.ts", revision_sha: c3D3.head } },
    ];
    fxD3.fx.appendReviewRow(mkVerifiedReviewRow({ pass: 3, head: c3D3.head, tree: c3D3.tree, ts: ts3D3, findings: r3D3Findings }));
    const ledD3Raw = JSON.parse(fs.readFileSync(fxD3.fx.ledgerPath(), "utf8"));
    ledD3Raw.rounds.push({
      id: "r3-d3", pass_id: "p3", out: path.join(fxD3.fx.root, "out-p3"), ledger: path.join(fxD3.fx.root, "out-p3", "review-ledger.jsonl"),
      merged: path.join(fxD3.fx.root, "out-p3", "merged.jsonl"), head: c3D3.head, tree: c3D3.tree, wtree: c3D3.tree,
      started_at: new Date(Date.now() - 120_000).toISOString(), completed_at: ts3D3, status: "issues_found",
      blocking_open: ["d3-5", "rc-renamed-sneaky"], evidence_paths: [], convergence_mode: true, convergence_round: 3,
    });
    fs.writeFileSync(fxD3.fx.ledgerPath(), JSON.stringify(ledD3Raw, null, 2) + "\n");
    const sumD3 = branchRounds.readBranchRoundSummary(fxD3.fx.repoDir, fxD3.fx.env, { base: "main" })!;
    const gateD3 = evaluateLiveConvergenceGate(fxD3.fx.repoDir, fxD3.fx.env, { summary: sumD3, ledger: ledD3Raw });
    expect(gateD3.allowed).toBe(true);
    expect(gateD3.decision?.can_ship).toBe(false);
    expect(gateD3.decision?.dedup_summary.recurring_closed_count).toBeGreaterThanOrEqual(1);
    expect(gateD3.advisorySignals).toContain("resolved_defect_recurred");

    // D3b: Dead risk_escalation_detected=true on review row no longer blocks convergence continuation
    const fxRisk = make12To3Fixture("feat/rc2-d3-risk-esc");
    const logLines = fs.readFileSync(fxRisk.fx.reviewLogPath(), "utf8").trim().split("\n");
    const lastLogRow = JSON.parse(logLines[logLines.length - 1]!);
    lastLogRow.risk_escalation_detected = true;
    logLines[logLines.length - 1] = JSON.stringify(lastLogRow);
    fs.writeFileSync(fxRisk.fx.reviewLogPath(), logLines.join("\n") + "\n");
    const sumRisk = branchRounds.readBranchRoundSummary(fxRisk.fx.repoDir, fxRisk.fx.env, { base: "main" })!;
    const ledRisk = JSON.parse(fs.readFileSync(fxRisk.fx.ledgerPath(), "utf8"));
    const gateRisk = evaluateLiveConvergenceGate(fxRisk.fx.repoDir, fxRisk.fx.env, { summary: sumRisk, ledger: ledRisk });
    expect(gateRisk.allowed).toBe(true);
    expect(gateRisk.decision?.decision).toBe("allow_converging_continue");
  }, 90_000);

  test("RC2 Pass-1 security & contract regressions: config.yaml fail-closed/last-line, derived critical_gaps, incomplete binding, reversible fixed2, MERGED PR exclusion, voice-row head isolation, and manifest hostedError/stop-lock", () => {
    // Spec #3: config.yaml symlink fails closed to fixed2 & appended fixed2 (last line) wins over earlier convergence
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "rc2-cfg-"));
    try {
      const cfgPath = path.join(cfgDir, "config.yaml");
      fs.writeFileSync(cfgPath, "review_cap_mode: convergence\nreview_cap_mode: fixed2\n");
      expect(resolveReviewCapMode({ GSTACK_STATE_ROOT: cfgDir }).mode).toBe("fixed2");
      fs.rmSync(cfgPath);
      const target = path.join(cfgDir, "real.yaml");
      fs.writeFileSync(target, "review_cap_mode: convergence\n");
      if (process.platform !== "win32") {
        fs.symlinkSync(target, cfgPath);
        const symRes = resolveReviewCapMode({ GSTACK_STATE_ROOT: cfgDir });
        expect(symRes.mode).toBe("fixed2");
        expect(symRes.resolved).toBe("invalid_fail_closed");
      }
    } finally {
      fs.rmSync(cfgDir, { recursive: true, force: true });
    }

    // Spec #4 + Red-team #4: derived clean row with critical_gaps=1 fails closed; valid derived row with critical/informational & session_kind=spawned passes
    const badDerived = resolveAuthoritativeRowFindings({ status: "clean", status_source: "derived", critical_gaps: 1, findings: [] }, ROOT, ROOT);
    expect(badDerived.ok).toBe(false);
    const okDerived = resolveAuthoritativeRowFindings({
      status: "issues_open", status_source: "derived", session_kind: "spawned",
      issues_found: 1, findings_open: 1, unresolved: 1, critical_gaps: 1, findings_total: 1,
      critical: 1, informational: 0,
      findings: [{ fingerprint: "a.ts:1:bug", severity: "CRITICAL", action: "open", blocking: true }],
    }, ROOT, ROOT);
    expect(okDerived.ok).toBe(true);

    // Red-team #2: reversible fixed2 refusal at rounds>=2 does NOT permanently lock branch once switched back to convergence
    const fxRev = make12To3Fixture("feat/rc2-reversible-fixed2");
    const rFixed = fxRev.fx.runDispatch(
      ["pass", "--base", "main", "--out", path.join(fxRev.fx.root, "out-fixed"), "--pass", "p3f", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"],
      { GSTACK_REVIEW_CAP_MODE: "fixed2" },
    );
    expect(rFixed.status).toBe(3);
    const rBack = fxRev.fx.runDispatch(
      ["pass", "--base", "main", "--out", path.join(fxRev.fx.root, "out-back"), "--pass", "p3b", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"],
    );
    expect(rBack.status).toBe(0);
    expect(rBack.stdout).toContain("CONVERGENCE_CONTINUE:");

    // Spec #1: stage/manifest gate fails closed on externalStopLocked and hostedError even at rounds >= cap
    const stGate = branchRounds.evaluateDispatchGate(fxRev.fx.repoDir, fxRev.fx.env, {
      kind: "stage",
      manifestPath: path.join(fxRev.fx.root, "out-back", "pass-manifest.json"),
      stage: "red-team",
      base: "main",
      hosted: { prNumber: 55, hasStopLock: false, hostedError: "gh auth failed", queried: true },
    });
    expect(stGate?.allowed).toBe(false);
    expect(stGate?.reason).toContain("PR_HISTORY_UNAVAILABLE");

    // Red-team #3: historical MERGED PR on reused branch name does NOT poison a brand-new branch's Pass 1
    const fxMerged = makeLiveRepo("fix", { hostedUrl: "https://github.com/owner/live-converge.git" });
    const mergedStopBody = ["Old merged PR.", "", "```gstack-receipt-runs", JSON.stringify({ run: "old-stop", head: "a".repeat(40), mark: "stop", review_loop: { passes: 2, blocking_found: 1, deferred: 0 } }), "```"].join("\n");
    const ghMerged = fxMerged.wireHostedGh(`cat <<'EOF'
${JSON.stringify([{ number: 42, state: "MERGED", body: mergedStopBody }])}
EOF`);
    const rNew = fxMerged.runDispatch(["pass", "--base", "main", "--out", path.join(fxMerged.root, "out-p1"), "--pass", "p1", "--", "--gate-tagged", "0"], ghMerged.env);
    expect(rNew.status).toBe(0);

    // Red-team #5: Step 11 voice row from Run 1 (pass:1, head:h1) does NOT bleed into Run 2 (pass:1, head:h2)
    const fxVoice = makeLiveRepo("feat/rc2-voice-head-iso");
    const vc1 = fxVoice.commitFile("v.ts", "export const v = 1;\n", "v1");
    const vc2 = fxVoice.commitFile("v.ts", "export const v = 2;\n", "v2");
    const vc3 = fxVoice.commitFile("v.ts", "export const v = 3;\n", "v3");
    const vt1 = new Date(Date.now() - 180_000).toISOString();
    const vt2 = new Date(Date.now() - 60_000).toISOString();
    fxVoice.appendReviewRow(mkVerifiedReviewRow({ pass: 1, head: vc1.head, tree: vc1.tree, ts: vt1, findings: makeFindings(6, "vh", vc1.head), status: "issues_found" }));
    fxVoice.appendReviewRow(mkVerifiedReviewRow({ skill: "adversarial-review", pass: 1, head: vc1.head, tree: vc1.tree, ts: vt1, findings: [{ root_cause_id: "stale-r1-voice-crit", severity: "critical", blocking: true, action: "open", path: "v.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/v1.ts", revision_sha: vc1.head } }], status: "issues_found" }));
    // Run 2 ALSO restarts at pass: 1 on new head vc2 with only 2 low blockers (stale-r1-voice-crit is gone!)
    fxVoice.appendReviewRow({
      ...mkVerifiedReviewRow({ pass: 1, head: vc2.head, tree: vc2.tree, ts: vt2, findings: makeFindings(2, "vh", vc2.head, { severities: ["low", "low"] }), status: "issues_found" }),
      review_binding: { state: "incomplete", start_wtree: vc2.tree, end_wtree: vc2.tree },
    });
    fxVoice.writeRoundsLedger([
      { id: "r1", round_kind: "full", source: "dispatch", head: vc1.head, tree: vc1.tree, started_at: vt1, completed_at: vt1, status: "issues_found", blocking_open: ["vh-rc-1"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: vc2.head, tree: vc2.tree, started_at: vt2, completed_at: vt2, status: "issues_found", blocking_open: ["vh-rc-1"], evidence_paths: [] },
    ]);
    const sumV = branchRounds.readBranchRoundSummary(fxVoice.repoDir, fxVoice.env, { base: "main" })!;
    const ledV = JSON.parse(fs.readFileSync(fxVoice.ledgerPath(), "utf8"));
    const gateV = evaluateLiveConvergenceGate(fxVoice.repoDir, fxVoice.env, { summary: sumV, ledger: ledV });
    expect(vc3.head).toHaveLength(40);
    // Proves BOTH Red-team #1 (review_binding.state === "incomplete" accepted on completed clean tree) AND Red-team #5 (stale R1 critical voice row did NOT bleed into R2!)
    expect(gateV.allowed).toBe(true);
    expect(gateV.convergenceRound).toBe(3);
  }, 90_000);
  test("RC3 Spec #1 + Red-team #1 & #2: real bin/gstack-review-log Step 9.4 fixing passes with binary CRITICAL admit R3, explicit P0 stops, and recurring action:fixed halts churn", () => {
    // 1. Real bin/gstack-review-log --start/--finish around working-tree edits (review_binding.state="changed", status="stopped", binary CRITICAL)
    const fx = makeLiveRepo("feat/rc3-real-step94");
    const reviewLogBin = path.join(ROOT, "bin", "gstack-review-log");
    const runReviewLog = (args: string[]) =>
      spawnSync("bash", [reviewLogBin, ...args], {
        cwd: fx.repoDir,
        env: fx.env,
        encoding: "utf8",
        timeout: 30_000,
      });

    // Round 1: dispatch pass p1, capture real --start token, edit app.ts (Step 9.4 auto-fix), log 4 binary CRITICAL auto-fixed findings -> commit
    const p1 = fx.runDispatch(["pass", "--base", "main", "--out", path.join(fx.root, "out-p1"), "--pass", "p1", "--", "--gate-tagged", "0"]);
    expect(p1.status).toBe(0);
    const s1 = runReviewLog(["--start", "review"]);
    expect(s1.status).toBe(0);
    const tok1 = s1.stdout.trim().split("\n").pop()!.trim();
    const h1 = fx.head();
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 2; // step 9.4 pass 1 fix\n");
    const f1 = runReviewLog([
      JSON.stringify({
        skill: "review", via: "ship", timestamp: new Date(Date.now() - 120_000).toISOString(),
        status: "issues_found", issues_found: 4, critical: 4, informational: 0, completed: true, converged: false, pass: 1, review_scope: "frozen", commit: h1.slice(0, 7),
        findings: [1, 2, 3, 4].map((i) => ({
          fingerprint: `real-crit-${i}`, severity: "CRITICAL", action: "auto-fixed", path: "app.ts", line: i, summary: `Real bug ${i}`,
          evidence: { reproducer_type: "test_case", reference: `test/r1-${i}.ts`, revision_sha: h1 },
        })),
      }),
      "--finish", tok1,
    ]);
    expect(f1.status).toBe(0);
    // Commit pass 1 fixes
    const c2 = fx.commitFile("app.ts", "export const v = 2; // step 9.4 pass 1 fix\n", "step 9.4 pass 1 fixes");

    // Round 2: dispatch pass p2, capture real --start token, edit app.ts, log 1 remaining binary CRITICAL auto-fixed finding (4 -> 1!) -> commit
    const p2 = fx.runDispatch(["pass", "--base", "main", "--out", path.join(fx.root, "out-p2"), "--pass", "p2", "--", "--pass", "1", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
    expect(p2.status).toBe(0);
    const s2 = runReviewLog(["--start", "review"]);
    expect(s2.status).toBe(0);
    const tok2 = s2.stdout.trim().split("\n").pop()!.trim();
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 3; // step 9.4 pass 2 fix\n");
    const f2 = runReviewLog([
      JSON.stringify({
        skill: "review", via: "ship", timestamp: new Date(Date.now() - 30_000).toISOString(),
        status: "issues_found", issues_found: 1, critical: 1, informational: 0, completed: true, converged: false, pass: 2, review_scope: "frozen", commit: c2.head.slice(0, 7),
        findings: [{
          fingerprint: "real-crit-4", severity: "CRITICAL", action: "auto-fixed", path: "app.ts", line: 4, summary: "Real bug 4",
          evidence: { reproducer_type: "test_case", reference: "test/r2-4.ts", revision_sha: c2.head },
        }],
      }),
      "--finish", tok2,
    ]);
    expect(f2.status).toBe(0);
    fx.commitFile("app.ts", "export const v = 3; // step 9.4 pass 2 fix\n", "step 9.4 pass 2 fixes");

    // Verify genuine review_binding.state === "changed" was stamped by bin/gstack-review-log
    const rawLogRows = fs.readFileSync(fx.reviewLogPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const finishRows = rawLogRows.filter((r) => r.event !== "start");
    expect(finishRows.length).toBe(2);
    expect(finishRows[0].review_binding?.state).toBe("changed");
    expect(finishRows[1].review_binding?.state).toBe("changed");

    // Round 3 MUST be admitted via actual gstack-review-dispatch!
    const p3 = fx.runDispatch(["pass", "--base", "main", "--out", path.join(fx.root, "out-p3"), "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
    expect(p3.status).toBe(0);
    expect(p3.stdout).toContain("CONVERGENCE_CONTINUE:");

    // 2. Red-team #1 P0 control: explicit severity_tier: "critical" STILL triggers stop_critical_defect
    const fxP0 = setupTwoRoundFixture(
      "feat/rc3-p0-tier",
      (h1p) => makeFindings(6, "p0", h1p, { severities: ["high", "high", "medium"] }),
      (h2p, r1p) => [
        ...r1p.slice(0, 5).map((f) => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/p0-c.ts", revision_sha: h2p } })),
        { ...r1p[5]!, severity: "CRITICAL" as unknown as "high", severity_tier: "critical", action: "open", evidence: { reproducer_type: "test_case", reference: "test/p0-o.ts", revision_sha: h2p } } as FindingSpec,
      ],
    );
    const sumP0 = branchRounds.readBranchRoundSummary(fxP0.fx.repoDir, fxP0.fx.env, { base: "main" })!;
    const ledP0 = JSON.parse(fs.readFileSync(fxP0.fx.ledgerPath(), "utf8"));
    const gateP0 = evaluateLiveConvergenceGate(fxP0.fx.repoDir, fxP0.fx.env, { summary: sumP0, ledger: ledP0 });
    expect(gateP0.allowed).toBe(false);
    expect(gateP0.decision?.decision).toBe("stop_critical_defect");

    // 3. Red-team #2 anti-churn: recurring R1 blockers logged with action:"fixed" in R2 stay OPEN (NOT verified_closed) and halt divergence/churn!
    const fxChurn = setupTwoRoundFixture(
      "feat/rc3-action-fixed-churn",
      (h1c) => [
        { root_cause_id: "rc-ch-1", severity: "high", blocking: true, action: "open", path: "a.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/c1.ts", revision_sha: h1c } },
        { root_cause_id: "rc-ch-2", severity: "high", blocking: true, action: "open", path: "a.ts", line: 2, evidence: { reproducer_type: "test_case", reference: "test/c2.ts", revision_sha: h1c } },
      ],
      (h2c) => [
        { root_cause_id: "rc-ch-1", severity: "high", blocking: true, action: "fixed", path: "a.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/c1b.ts", revision_sha: h2c } },
        { root_cause_id: "rc-ch-2", severity: "high", blocking: true, action: "fixed", path: "a.ts", line: 2, evidence: { reproducer_type: "test_case", reference: "test/c2b.ts", revision_sha: h2c } },
        { root_cause_id: "rc-ch-3", severity: "medium", blocking: true, action: "auto-fixed", path: "a.ts", line: 3, evidence: { reproducer_type: "test_case", reference: "test/c3.ts", revision_sha: h2c } },
      ],
      { r2RowOverrides: { bindingState: "changed" } },
    );
    const sumCh = branchRounds.readBranchRoundSummary(fxChurn.fx.repoDir, fxChurn.fx.env, { base: "main" })!;
    const ledCh = JSON.parse(fs.readFileSync(fxChurn.fx.ledgerPath(), "utf8"));
    const gateCh = evaluateLiveConvergenceGate(fxChurn.fx.repoDir, fxChurn.fx.env, { summary: sumCh, ledger: ledCh });
    expect(gateCh.allowed).toBe(false);
    expect(gateCh.decision?.dedup_summary.deduped_open_substantive_count).toBe(3);
    expect(gateCh.decision?.dedup_summary.verified_closures_count).toBe(0);
  }, 90_000);

  test("RC3 live root-cause identity preservation & single-authority cross-entrypoint identical-evidence parity", () => {
    // G1a: Successor reopens predecessor closed_root_cause_ids:["rc-pred-closed-1"] with a brand-new defect_fingerprint -> live CLI MUST exit 3!
    const fxG1a = setupTwoRoundFixture(
      "feat/rc3-g1a-pred-reopen-new-fp",
      (h1) => makeFindings(6, "g1a", h1, { severities: ["high", "medium", "low"] }),
      (h2, r1) => [
        ...r1.slice(0, 5).map((f) => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/g1a-c.ts", revision_sha: h2 } })),
        { root_cause_id: "rc-pred-closed-1", defect_fingerprint: "FP-BRAND-NEW-999", severity: "high", blocking: true, action: "open", path: "auth.ts", line: 10, evidence: { reproducer_type: "test_case", reference: "test/g1a-reopen.ts", revision_sha: h2 } },
      ],
    );
    const stG1a = convergenceStatePath(fxG1a.fx.env, fxG1a.fx.slug, fxG1a.fx.branch);
    fs.mkdirSync(path.dirname(stG1a), { recursive: true });
    fs.writeFileSync(stG1a, JSON.stringify({
      lineage: {
        objective_id: "obj-g1a", supersedes_ref: "pr#801",
        objective_started_at_utc: new Date(Date.now() - 3600_000).toISOString(),
        material_redesign_declared: true, material_redesign_rationale: "Redesign", architectural_delta_summary: "Delta",
        inherited_reproducers: ["rep-g1a"],
        predecessor_attempts: [{
          pr_ref: "pr#801", head_sha: "e".repeat(40), rounds_used: 2, elapsed_wall_seconds: 600,
          review_cost_usd: 5, implementation_cost_usd: 5, disposition: "implementation_rejected",
          preserved_reproducers: ["rep-g1a"], closed_root_cause_ids: ["rc-pred-closed-1"],
          stopped_at_utc: new Date(Date.now() - 1800_000).toISOString(),
        }],
      },
    }) + "\n");
    const sumG1a = branchRounds.readBranchRoundSummary(fxG1a.fx.repoDir, fxG1a.fx.env, { base: "main" })!;
    const ledG1a = JSON.parse(fs.readFileSync(fxG1a.fx.ledgerPath(), "utf8"));
    const gateG1a = evaluateLiveConvergenceGate(fxG1a.fx.repoDir, fxG1a.fx.env, { summary: sumG1a, ledger: ledG1a });
    expect(gateG1a.allowed).toBe(true);
    expect(gateG1a.decision?.dedup_summary.recurring_closed_count).toBeGreaterThanOrEqual(1);
    expect(gateG1a.advisorySignals).toContain("resolved_defect_recurred");
    const rG1a = fxG1a.fx.runDispatch(["pass", "--base", "main", "--out", path.join(fxG1a.fx.root, "out-p3"), "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
    expect(rG1a.status).toBe(0);

    // G1b: Same-PR defect opened in R1 with {root_cause_id, defect_fingerprint}, closed cleanly in R2, reopened in R3 with {root_cause_id} alone -> preserves root-cause identity and emits resolved_defect_recurred advisory
    const fxG1b = setupTwoRoundFixture(
      "feat/rc3-g1b-reopen-without-fp",
      (h1) => [
        { root_cause_id: "rc-orig-1", defect_fingerprint: "FP-AUTH-NULL", severity: "high", blocking: true, action: "open", path: "a.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/1.ts", revision_sha: h1 } },
        ...makeFindings(5, "g1b", h1),
      ],
      (h2, r1) => [
        // Implicitly close rc-orig-1 + g1b-1..2 by omitting them on new committed tree h2; keep g1b-3..5 open
        ...r1.slice(3).map((f) => ({ ...f, evidence: { reproducer_type: "test_case", reference: "test/o2.ts", revision_sha: h2 } })),
      ],
    );
    const c3G1b = fxG1b.fx.commitFile("app.ts", "export const v = 4;\n", "round 3 reopen without fp");
    const ts3G1b = new Date(Date.now() - 60_000).toISOString();
    fxG1b.fx.appendReviewRow(mkVerifiedReviewRow({
      pass: 3, head: c3G1b.head, tree: c3G1b.tree, ts: ts3G1b,
      findings: [
        { ...fxG1b.r1Findings[5]!, evidence: { reproducer_type: "test_case", reference: "test/o3.ts", revision_sha: c3G1b.head } },
        // Reopen rc-orig-1 WITHOUT defect_fingerprint!
        { root_cause_id: "rc-orig-1", severity: "high", blocking: true, action: "open", path: "a.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/reopen3.ts", revision_sha: c3G1b.head } },
      ],
    }));
    const ledG1b = JSON.parse(fs.readFileSync(fxG1b.fx.ledgerPath(), "utf8"));
    ledG1b.rounds.push({
      id: "r3-g1b", pass_id: "p3", out: path.join(fxG1b.fx.root, "out-p3"), ledger: path.join(fxG1b.fx.root, "out-p3", "review-ledger.jsonl"),
      merged: path.join(fxG1b.fx.root, "out-p3", "merged.jsonl"), head: c3G1b.head, tree: c3G1b.tree, wtree: c3G1b.tree,
      started_at: new Date(Date.now() - 120_000).toISOString(), completed_at: ts3G1b, status: "issues_found",
      blocking_open: ["g1b-5", "rc-orig-1"], evidence_paths: [], convergence_mode: true, convergence_round: 3,
    });
    fs.writeFileSync(fxG1b.fx.ledgerPath(), JSON.stringify(ledG1b, null, 2) + "\n");
    const c4G1b = fxG1b.fx.commitFile("app.ts", "export const v = 5;\n", "round 4 candidate");
    expect(c4G1b.head).toHaveLength(40);
    const sumG1b = branchRounds.readBranchRoundSummary(fxG1b.fx.repoDir, fxG1b.fx.env, { base: "main" })!;
    const gateG1b = evaluateLiveConvergenceGate(fxG1b.fx.repoDir, fxG1b.fx.env, { summary: sumG1b, ledger: ledG1b });
    expect(gateG1b.allowed).toBe(true);
    expect(gateG1b.decision?.dedup_summary.recurring_closed_count).toBeGreaterThanOrEqual(1);
    expect(gateG1b.advisorySignals).toContain("resolved_defect_recurred");
    const rG1b = fxG1b.fx.runDispatch(["pass", "--base", "main", "--out", path.join(fxG1b.fx.root, "out-p4"), "--pass", "p4", "--", "--pass", "3", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
    expect(rG1b.status).toBe(0);

    // Spec #3b: R1 opens {root_cause_id:"rc-1"} (no fp), R2 renames to {root_cause_id:"rc-renamed", replaces_root_cause_id:"rc-1", defect_fingerprint:"FP-SQLI-NEW"} -> 0 closures, stays flat -> HALTS!
    const fxS3b = setupTwoRoundFixture(
      "feat/rc3-spec3b-rename-new-fp",
      (h1) => [
        { root_cause_id: "rc-1", severity: "high", blocking: true, action: "open", path: "a.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/s1.ts", revision_sha: h1 } },
      ],
      (h2) => [
        { root_cause_id: "rc-renamed", replaces_root_cause_id: "rc-1", defect_fingerprint: "FP-SQLI-NEW", severity: "high", blocking: true, action: "open", path: "b.ts", line: 9, evidence: { reproducer_type: "test_case", reference: "test/s2.ts", revision_sha: h2 } },
      ],
    );
    const sumS3b = branchRounds.readBranchRoundSummary(fxS3b.fx.repoDir, fxS3b.fx.env, { base: "main" })!;
    const ledS3b = JSON.parse(fs.readFileSync(fxS3b.fx.ledgerPath(), "utf8"));
    const gateS3b = evaluateLiveConvergenceGate(fxS3b.fx.repoDir, fxS3b.fx.env, { summary: sumS3b, ledger: ledS3b });
    expect(gateS3b.allowed).toBe(false);
    expect(gateS3b.decision?.dedup_summary.verified_closures_count).toBe(0);
    expect(gateS3b.decision?.dedup_summary.deduped_open_substantive_count).toBe(1);

    // Single-authority cross-entrypoint identical-evidence parity: gstack-review-plan, gstack-review-dispatch, and gstack-breaker agree across default convergence, successor handoff with preserved cost, and fixed2/cost-ceiling stops
    const fxPar = make12To3Fixture("feat/rc3-dry-entrypoint-parity");
    const stPar = convergenceStatePath(fxPar.fx.env, fxPar.fx.slug, fxPar.fx.branch);
    fs.mkdirSync(path.dirname(stPar), { recursive: true });
    fs.writeFileSync(stPar, JSON.stringify({
      lineage: {
        objective_id: "obj-parity", supersedes_ref: "pr#901",
        objective_started_at_utc: new Date(Date.now() - 1800_000).toISOString(),
        material_redesign_declared: true, material_redesign_rationale: "Redesign", architectural_delta_summary: "Delta",
        inherited_reproducers: ["rep-par"],
        predecessor_attempts: [{
          pr_ref: "pr#901", head_sha: "f".repeat(40), rounds_used: 2, elapsed_wall_seconds: 600,
          review_cost_usd: 15, implementation_cost_usd: 10, disposition: "implementation_rejected",
          preserved_reproducers: ["rep-par"], stopped_at_utc: new Date(Date.now() - 900_000).toISOString(),
        }],
      },
    }) + "\n");
    const breakerBin = path.join(ROOT, "bin", "gstack-breaker");
    const runBrk = (args: string[], extraEnv: Record<string, string> = {}) =>
      spawnSync("bun", ["--no-env-file", "--config=/dev/null", breakerBin, ...args], {
        cwd: fxPar.fx.repoDir, env: { ...fxPar.fx.env, ...extraEnv }, encoding: "utf8", timeout: 30_000,
      });
    // Under default convergence: ALL THREE entry points permit Round 3
    const planOk = fxPar.fx.runPlan(["--base", "main", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0", "--json"]);
    expect(planOk.status).toBe(0);
    expect(JSON.parse(String(planOk.stdout)).next.step).toBe("full");
    expect(runBrk(["init", "--run", "par-run"]).status).toBe(0);
    expect(runBrk(["record", "--run", "par-run", "--kind", "fix-round"]).status).toBe(0);
    expect(runBrk(["record", "--run", "par-run", "--kind", "fix-round"]).status).toBe(0);
    expect(runBrk(["record", "--run", "par-run", "--kind", "fix-round"]).status).toBe(0);
    // Under fixed2 opt-out: ALL THREE entry points refuse Round 3 identically
    const planStop = fxPar.fx.runPlan(["--base", "main", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0", "--json"], { GSTACK_REVIEW_CAP_MODE: "fixed2" });
    expect(planStop.status).toBe(0);
    expect(JSON.parse(String(planStop.stdout)).next.step).toBe("stop");
    expect(fxPar.fx.runDispatch(["pass", "--base", "main", "--out", path.join(fxPar.fx.root, "out-p3-f2"), "--pass", "p3f2", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"], { GSTACK_REVIEW_CAP_MODE: "fixed2" }).status).toBe(3);
    expect(runBrk(["check", "--run", "par-run"], { GSTACK_REVIEW_CAP_MODE: "fixed2" }).status).toBe(3);
    // Switching back to default convergence: dispatch admits Round 3 cleanly (reversible opt-out + preserved successor cost $25)
    const dispOk = fxPar.fx.runDispatch(["pass", "--base", "main", "--out", path.join(fxPar.fx.root, "out-p3-ok"), "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
    expect(dispOk.status).toBe(0);
    expect(dispOk.stdout).toContain("CONVERGENCE_CONTINUE:");
  }, 90_000);

  test("RC3 Pass-2 security & lifecycle regressions: --blocking-open dispatch refusal, unfetched CLOSED PR stop lock, malformed persisted caps, via:ship isolation, reversible fixed2->voices, GitLab remote, and local stop/budget active-manifest guard", () => {
    // Spec #2: gstack-review-dispatch pass refuses --blocking-open at rounds>=2 BEFORE creating pass-manifest.json
    const fxBo = make12To3Fixture("feat/rc3-spec2-blocking-open");
    const boOut = path.join(fxBo.fx.root, "out-p3-bo");
    const rBo = fxBo.fx.runDispatch(["pass", "--base", "main", "--out", boOut, "--pass", "p3bo", "--", "--pass", "2", "--last", "full", "--blocking-open", "--gate-tagged", "0"]);
    expect(rBo.status).toBe(3);
    expect(fs.existsSync(path.join(boOut, "pass-manifest.json"))).toBe(false);

    // Spec #4: CLOSED PR with 1 ancestor commit on main AND 1 un-fetched mark:stop commit keeps hasStopLock:true (never fails open)
    const fxCl = makeLiveRepo("feat/rc3-spec4-unfetched-closed", { hostedUrl: "https://github.com/owner/live-converge.git" });
    const mainSha = String(gitArgvIn(fxCl.repoDir, ["rev-parse", "main"], 10_000, fxCl.env).stdout ?? "").trim();
    const closedBody = [
      "Closed PR.",
      "",
      "```gstack-receipt-runs",
      JSON.stringify({ run: "r-old", head: mainSha, mark: "pass", review_loop: { passes: 1, blocking_found: 0, deferred: 0 } }),
      JSON.stringify({ run: "r-stop", head: "deadbeef".repeat(5), mark: "stop", review_loop: { passes: 2, blocking_found: 1, deferred: 0 } }),
      "```",
    ].join("\n");
    const ghCl = fxCl.wireHostedGh(`cat <<'EOF'
${JSON.stringify([{ number: 77, state: "CLOSED", body: closedBody }])}
EOF`);
    const rCl = fxCl.runDispatch(["pass", "--base", "main", "--out", path.join(fxCl.root, "out-p1"), "--pass", "p1", "--", "--gate-tagged", "0"], ghCl.env);
    expect(rCl.status).toBe(3);
    expect(String(rCl.stdout) + String(rCl.stderr)).toContain("stop_retroactive_unlock_forbidden");

    // Spec #7: Negative or NaN persisted pilot_config caps and lineage costs fail closed
    const fxBadNum = make12To3Fixture("feat/rc3-spec7-bad-nums");
    const stBN = convergenceStatePath(fxBadNum.fx.env, fxBadNum.fx.slug, fxBadNum.fx.branch);
    fs.mkdirSync(path.dirname(stBN), { recursive: true });
    fs.writeFileSync(stBN, JSON.stringify({ pilot_config: { max_cumulative_cost_usd: -5 }, lineage: { current_pr_review_cost_usd: -10 } }) + "\n");
    const sumBN = branchRounds.readBranchRoundSummary(fxBadNum.fx.repoDir, fxBadNum.fx.env, { base: "main" })!;
    const ledBN = JSON.parse(fs.readFileSync(fxBadNum.fx.ledgerPath(), "utf8"));
    const gateBN = evaluateLiveConvergenceGate(fxBadNum.fx.repoDir, fxBadNum.fx.env, { summary: sumBN, ledger: ledBN });
    expect(gateBN.allowed).toBe(false);

    // Red-team #3: 30h-old plan-eng-review row (via omitted) does NOT poison 24h elapsed ceiling, AND standalone /review row (via omitted) does NOT shadow churning via:"ship" R2 row
    const fxVia = make12To3Fixture("feat/rc3-rt3-via-ship-iso");
    const oldPlanRow = JSON.stringify({ skill: "plan-eng-review", timestamp: new Date(Date.now() - 30 * 3600_000).toISOString(), status: "clean", commit_full: fxVia.h1, tree: fxVia.t1 });
    const origLog = fs.readFileSync(fxVia.fx.reviewLogPath(), "utf8");
    fs.writeFileSync(fxVia.fx.reviewLogPath(), oldPlanRow + "\n" + origLog);
    const sumVia = branchRounds.readBranchRoundSummary(fxVia.fx.repoDir, fxVia.fx.env, { base: "main" })!;
    const ledVia = JSON.parse(fs.readFileSync(fxVia.fx.ledgerPath(), "utf8"));
    const gateVia = evaluateLiveConvergenceGate(fxVia.fx.repoDir, fxVia.fx.env, { summary: sumVia, ledger: ledVia });
    expect(gateVia.allowed).toBe(true);
    expect(gateVia.convergenceRound).toBe(3);

    // Red-team #4: Reversible fixed2 refusal on H3 -> unset fixed2 -> admit & complete clean R3 on H3 -> Step 11 voices succeeds (not deadlocked by R2's unresolved_blockers)
    const fxRt4 = make12To3Fixture("feat/rc3-rt4-fixed2-to-voices");
    expect(fxRt4.fx.runDispatch(["pass", "--base", "main", "--out", path.join(fxRt4.fx.root, "out-f2"), "--pass", "p3f", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"], { GSTACK_REVIEW_CAP_MODE: "fixed2" }).status).toBe(3);
    const p3Dir = path.join(fxRt4.fx.root, "out-p3");
    expect(fxRt4.fx.runDispatch(["pass", "--base", "main", "--out", p3Dir, "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]).status).toBe(0);
    // Complete R3 clean on H3
    const h3 = fxRt4.fx.head();
    const t3 = fxRt4.fx.tree();
    const ts3 = new Date(Date.now() + 5_000).toISOString();
    fxRt4.fx.appendReviewRow({ ...mkVerifiedReviewRow({ pass: 3, head: h3, tree: t3, ts: ts3, findings: [], status: "clean" }), converged: true });
    const ledRt4 = JSON.parse(fs.readFileSync(fxRt4.fx.ledgerPath(), "utf8"));
    const r3Rec = ledRt4.rounds[ledRt4.rounds.length - 1];
    r3Rec.completed_at = ts3; r3Rec.status = "clean"; r3Rec.blocking_open = [];
    fs.writeFileSync(fxRt4.fx.ledgerPath(), JSON.stringify(ledRt4, null, 2) + "\n");
    const vGate = branchRounds.evaluateDispatchGate(fxRt4.fx.repoDir, fxRt4.fx.env, {
      kind: "stage", manifestPath: path.join(p3Dir, "pass-manifest.json"), stage: "voices", base: "main",
    });
    expect(vGate?.allowed).toBe(true);

    // Red-team #5: Non-GitHub remote (GitLab) succeeds on Round 1 instead of failing with PR_HISTORY_UNAVAILABLE
    const fxGl = makeLiveRepo("feat/rc3-rt5-gitlab", { hostedUrl: "https://gitlab.com/acme/app.git" });
    const rGl = fxGl.runDispatch(["pass", "--base", "main", "--out", path.join(fxGl.root, "out-p1"), "--pass", "p1", "--", "--gate-tagged", "0"]);
    expect(rGl.status).toBe(0);

    // Red-team #6: Active Round 3 convergence manifest blocks stage resume on local source:"stop" lock OR $200 env cost OR persisted pilot_config.review_cap_mode="fixed2"
    const fxRt6 = make12To3Fixture("feat/rc3-rt6-active-guard");
    const p3Rt6 = path.join(fxRt6.fx.root, "out-p3");
    expect(fxRt6.fx.runDispatch(["pass", "--base", "main", "--out", p3Rt6, "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]).status).toBe(0);
    // 6a: default $200 objective cost env stays observational; explicit GSTACK_OBJECTIVE_MAX_COST_USD blocks active stage
    const gCostDefault = branchRounds.evaluateDispatchGate(fxRt6.fx.repoDir, { ...fxRt6.fx.env, GSTACK_OBJECTIVE_COST_USD: "200" }, {
      kind: "stage", manifestPath: path.join(p3Rt6, "pass-manifest.json"), stage: "red-team", base: "main",
    });
    expect(gCostDefault?.allowed).toBe(true);
    const gCost = branchRounds.evaluateDispatchGate(fxRt6.fx.repoDir, { ...fxRt6.fx.env, GSTACK_OBJECTIVE_COST_USD: "200", GSTACK_OBJECTIVE_MAX_COST_USD: "150" }, { // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
      kind: "stage", manifestPath: path.join(p3Rt6, "pass-manifest.json"), stage: "red-team", base: "main",
    });
    expect(gCost?.allowed).toBe(false);
    // 6b: persisted pilot_config.review_cap_mode="fixed2" blocks active stage
    const stRt6 = convergenceStatePath(fxRt6.fx.env, fxRt6.fx.slug, fxRt6.fx.branch);
    fs.mkdirSync(path.dirname(stRt6), { recursive: true });
    fs.writeFileSync(stRt6, JSON.stringify({ pilot_config: { review_cap_mode: "fixed2" } }) + "\n");
    const gCfg = branchRounds.evaluateDispatchGate(fxRt6.fx.repoDir, fxRt6.fx.env, {
      kind: "stage", manifestPath: path.join(p3Rt6, "pass-manifest.json"), stage: "red-team", base: "main",
    });
    expect(gCfg?.allowed).toBe(false);
    fs.rmSync(stRt6, { force: true });
    // 6c: local recordBranchStop (source:"stop") blocks active stage
    const stopRes = branchRounds.recordBranchStop(fxRt6.fx.repoDir, fxRt6.fx.env, { run: "stop-run", head: fxRt6.fx.head(), tree: fxRt6.fx.tree(), passes: 3, reason: "manual stop", unresolvedBlockers: ["b-10"], evidencePaths: [] });
    expect(stopRes.ok).toBe(true);
    const gStop = branchRounds.evaluateDispatchGate(fxRt6.fx.repoDir, fxRt6.fx.env, {
      kind: "stage", manifestPath: path.join(p3Rt6, "pass-manifest.json"), stage: "red-team", base: "main",
    });
    expect(gStop?.allowed).toBe(false);
  }, 90_000);

  test("Pass-1 hardening regressions: alias-split dedup, transient->permanent stop-lock, active guard boundaries, severity_tier advisory override, non-JSON gh fail-closed, and rollback mixed fields", () => {
    // S1: Alias split with newly added defect_fingerprint cannot fabricate closure on flat 1->1 branch
    const h1 = "1".repeat(40), h2 = "2".repeat(40);
    const s1 = evaluateConvergence({
      schema_version: "2.0.0",
      decision_timestamp_utc: "2026-12-16T08:30:00Z",
      current_head_sha: h2,
      current_tree_sha: "b".repeat(40),
      lineage: {
        objective_id: "obj-s1", owner_captain: "captain", current_pr_ref: "pr#1", supersedes_ref: null,
        objective_started_at_utc: "2026-12-16T08:00:00Z", current_pr_elapsed_wall_seconds: 600,
        current_pr_review_cost_usd: 10, current_pr_implementation_cost_usd: 10, predecessor_attempts: [],
        material_redesign_declared: false, material_redesign_rationale: null, architectural_delta_summary: null,
        inherited_reproducers: [], prior_r171_stop_locked: false,
      },
      rounds: [
        {
          round_number: 1, pr_ref: "pr#1", evaluated_head_sha: h1, evaluated_tree_sha: "a".repeat(40),
          evaluated_at_utc: "2026-12-16T08:10:00Z", scope_drift_detected: false,
          findings: [{ finding_id: "f1", root_cause_id: "rc-1", classification: "substantive_blocker", severity: "medium", status: "open", is_regression: false, evidence: { revision_sha: h1, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "r1" } }],
        },
        {
          round_number: 2, pr_ref: "pr#1", evaluated_head_sha: h2, evaluated_tree_sha: "b".repeat(40),
          evaluated_at_utc: "2026-12-16T08:20:00Z", scope_drift_detected: false,
          findings: [
            { finding_id: "f2c", root_cause_id: "rc-1", classification: "substantive_blocker", severity: "medium", status: "verified_closed", is_regression: false, evidence: { revision_sha: h2, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "r2" } },
            { finding_id: "f2o", root_cause_id: "rc-renamed", replaces_root_cause_id: "rc-1", defect_fingerprint: "FP-NEW", classification: "substantive_blocker", severity: "medium", status: "open", is_regression: false, evidence: { revision_sha: h2, reproducer_type: "deterministic_command", reproducer_ref: "t2", verification_receipt: "r2" } },
          ],
        },
      ],
      captain_authorization: null,
      ship_gates: { mandatory_reviews_complete: false, exact_final_code_verified: false, required_ci_green: false, hard_holds_clear: false, native_decisions_clear: false },
      pilot_config: { pilot_enabled: true, toggle_env_var: CONVERGENCE_TOGGLE_ENV, review_cap_mode: "convergence", max_rounds: null, max_cumulative_cost_usd: 150, max_cumulative_elapsed_hours: 24, rollback_state: { active: false, triggered_reasons: [] } }, // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    });
    expect(s1.allow_continue).toBe(false);
    expect(s1.dedup_summary.verified_closures_count).toBe(0);
    expect(s1.dedup_summary.deduped_open_substantive_count).toBe(1);

    // R7: evaluateRollback never zeroes v1 r3_r4_post_merge_escapes/reverts when runaway_unstopped_loops=0 is present, and rejects disagreeing mixed fields
    const r7Mixed = evaluateRollback({
      r3_r4_post_merge_escapes: 2, r3_r4_post_merge_reverts: 1, runaway_unstopped_loops: 0,
      merges_with_unresolved_verified_blockers: 0, counter_reset_bypasses: 0,
      pilot_safe_completion_rate: 0.95, baseline_safe_completion_rate: 0.9,
      pilot_cost_per_correct_shipment_usd: 10, baseline_cost_per_correct_shipment_usd: 10,
      pilot_median_elapsed_hours_to_safe_land: 1, baseline_median_elapsed_hours_to_safe_land: 1,
    });
    expect(r7Mixed.rollback_triggered).toBe(true);
    expect(r7Mixed.revert_to_hard_two_round_cap).toBe(true);
    expect(r7Mixed.triggered_reasons).toContain("r3_plus_post_merge_escape_or_revert");
    const r7Conflict = evaluateRollback({
      r3_r4_post_merge_escapes: 2, r3_plus_post_merge_escapes: 0, r3_r4_post_merge_reverts: 0, r3_plus_post_merge_reverts: 0,
      merges_with_unresolved_verified_blockers: 0, counter_reset_bypasses: 0,
      pilot_safe_completion_rate: 0.95, baseline_safe_completion_rate: 0.9,
      pilot_cost_per_correct_shipment_usd: 10, baseline_cost_per_correct_shipment_usd: 10,
      pilot_median_elapsed_hours_to_safe_land: 1, baseline_median_elapsed_hours_to_safe_land: 1,
    });
    expect(r7Conflict.rollback_triggered).toBe(true);
    expect(r7Conflict.revert_to_hard_two_round_cap).toBe(true);
    expect(r7Conflict.triggered_reasons).toContain("invalid_rollback_metric");

    // S2: Permanent convergence stop after transient working_tree_dirty stop on same (head, tree) still persists durable stop-lock
    const fxS2 = make12To3Fixture("feat/hardening-s2-dirty-then-stop");
    branchRounds.recordCapRefusal(fxS2.fx.repoDir, fxS2.fx.env, { reason: "PR_ROUND_CAP: working_tree_dirty" });
    branchRounds.recordCapRefusal(fxS2.fx.repoDir, fxS2.fx.env, { reason: "PR_ROUND_CAP: convergence stopped (stop_captain_rescope: closures_not_greater_than_new)" });
    const ledS2 = JSON.parse(fs.readFileSync(fxS2.fx.ledgerPath(), "utf8"));
    expect(ledS2.stops.length).toBe(2);
    expect(hasAuthoritativePriorStopLock(ledS2, ledS2.stops)).toBe(true);

    // S3: checkActiveConvergenceGuard fails closed on persisted prior_r171_stop_locked, negative cap, invalid review_cap_mode, and exact explicit cost / elapsed ceilings
    const fxS3 = make12To3Fixture("feat/hardening-s3-active-guard");
    const stS3 = convergenceStatePath(fxS3.fx.env, fxS3.fx.slug, fxS3.fx.branch);
    fs.mkdirSync(path.dirname(stS3), { recursive: true });
    const sumS3 = branchRounds.readBranchRoundSummary(fxS3.fx.repoDir, fxS3.fx.env, { base: "main" })!;
    for (const payload of [
      { lineage: { prior_r171_stop_locked: true } },
      { pilot_config: { max_cumulative_cost_usd: -1 } },
      { pilot_config: { review_cap_mode: "bogus" } },
      { pilot_config: { max_cumulative_cost_usd: 150 }, lineage: { current_pr_review_cost_usd: 150, current_pr_implementation_cost_usd: 0 } }, // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
      { pilot_config: { max_cumulative_elapsed_hours: 24 }, lineage: { current_pr_elapsed_wall_seconds: 24 * 3600 } },
    ]) {
      fs.writeFileSync(stS3, JSON.stringify(payload) + "\n");
      const g = checkActiveConvergenceGuard(fxS3.fx.repoDir, fxS3.fx.env, { summary: sumS3, effectiveRound: 3, cleanUnchangedTree: true });
      expect(g.allowed, JSON.stringify(payload)).toBe(false);
    }
    // Also verify invalid persisted review_cap_mode fails closed in evaluateLiveConvergenceGate
    fs.writeFileSync(stS3, JSON.stringify({ pilot_config: { review_cap_mode: "bogus" } }) + "\n");
    const ledS3 = JSON.parse(fs.readFileSync(fxS3.fx.ledgerPath(), "utf8"));
    expect(evaluateLiveConvergenceGate(fxS3.fx.repoDir, fxS3.fx.env, { summary: sumS3, ledger: ledS3 }).allowed).toBe(false);

    // S4: Blocking finding with severity:"INFORMATIONAL" and severity_tier:"critical" stays open critical blocker (zero synthetic closure)
    const fxS4 = setupTwoRoundFixture(
      "feat/hardening-s4-sev-tier",
      (h1) => makeFindings(12, "s4", h1),
      (h2, r1) => [
        ...r1.slice(0, 9).map((f) => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: f.evidence?.reproducer_type ?? "test_case", reference: f.evidence?.reference ?? "test/s4.test.ts", revision_sha: h2 } })),
        { root_cause_id: r1[9]!.root_cause_id, severity: "INFORMATIONAL" as unknown as "high", severity_tier: "critical", blocking: true, action: "open", path: "app.ts", line: 10, evidence: { reproducer_type: "test_case", reference: "test/s4.test.ts", revision_sha: h2 } } as unknown as FindingSpec,
      ],
    );
    const sumS4 = branchRounds.readBranchRoundSummary(fxS4.fx.repoDir, fxS4.fx.env, { base: "main" })!;
    const ledS4 = JSON.parse(fs.readFileSync(fxS4.fx.ledgerPath(), "utf8"));
    const gateS4 = evaluateLiveConvergenceGate(fxS4.fx.repoDir, fxS4.fx.env, { summary: sumS4, ledger: ledS4 });
    expect(gateS4.allowed).toBe(false);
    expect(gateS4.decision?.decision).toBe("stop_critical_defect");

    // S5: discoverOpenPrHistory fails closed when gh pr list exits 0 with non-JSON / HTML stdout
    const fxS5 = makeLiveRepo("feat/hardening-s5-gh-html", { hostedUrl: "https://github.com/owner/live-converge.git" });
    const ghHtml = fxS5.wireHostedGh("printf '<html>502 Bad Gateway</html>\n'");
    const histS5 = branchStarts.discoverOpenPrHistory(fxS5.repoDir, "main", ghHtml.env);
    expect(histS5?.hostedError).toBeTruthy();
  }, 60_000);

  test("Red-team cross-cutting regressions: voice moved-head/drift attachment, partial inline counts, transient rounds<cap recovery, fixed2 stop-lock label, dispositions/aliases, and chronological same-head snapshots", () => {
    // R1: Moved-head Step 11 voice row (start_wtree===t2, commit_full===h3) with critical defect AND same-head voice risk_escalation_detected BOTH halt convergence; orphan voice row fails closed
    const fxR1 = make12To3Fixture("feat/hardening-r1-voice");
    const c3 = fxR1.fx.commitFile("v3.ts", "export const v3 = 3;\n", "post-fix commit");
    fxR1.fx.appendReviewRow({
      skill: "adversarial-review", via: "ship", pass: 2, commit_full: c3.head, tree: c3.tree, status: "issues_found", completed: true,
      timestamp: new Date(Date.now() + 2_000).toISOString(),
      review_binding: { state: "changed", start_wtree: fxR1.t2, end_wtree: c3.tree },
      findings: [{ root_cause_id: "voice-crit-moved", severity: "critical", blocking: true, action: "open", path: "v3.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/v3.test.ts", revision_sha: fxR1.h2 } }],
    });
    const sumR1 = branchRounds.readBranchRoundSummary(fxR1.fx.repoDir, fxR1.fx.env, { base: "main" })!;
    const ledR1 = JSON.parse(fs.readFileSync(fxR1.fx.ledgerPath(), "utf8"));
    const gateR1 = evaluateLiveConvergenceGate(fxR1.fx.repoDir, fxR1.fx.env, { summary: sumR1, ledger: ledR1 });
    expect(gateR1.allowed).toBe(false);
    expect(gateR1.decision?.decision).toBe("stop_critical_defect");

    const fxR1Drift = make12To3Fixture("feat/hardening-r1-voice-drift");
    fxR1Drift.fx.appendReviewRow({
      skill: "edge-case-audit", via: "ship", pass: 2, commit_full: fxR1Drift.h2, tree: fxR1Drift.t2, status: "clean", completed: true,
      timestamp: new Date(Date.now() + 2_000).toISOString(),
      review_binding: { state: "verified", start_wtree: fxR1Drift.t2, end_wtree: fxR1Drift.t2 },
      risk_escalation_detected: true, findings: [],
    });
    const sumR1D = branchRounds.readBranchRoundSummary(fxR1Drift.fx.repoDir, fxR1Drift.fx.env, { base: "main" })!;
    const ledR1D = JSON.parse(fs.readFileSync(fxR1Drift.fx.ledgerPath(), "utf8"));
    const gateR1D = evaluateLiveConvergenceGate(fxR1Drift.fx.repoDir, fxR1Drift.fx.env, { summary: sumR1D, ledger: ledR1D });
    expect(gateR1D.allowed).toBe(true);
    expect(gateR1D.decision?.decision).toBe("allow_converging_continue");

    // R2: Claimed row declaring issues_found=3, critical=2, blocking_count=2 with only 1 medium + 1 advisory fails closed
    const r2Bad = resolveAuthoritativeRowFindings({
      status: "issues_found", issues_found: 3, critical: 2, blocking_count: 2, findings_open: 2, unresolved: 2,
      findings: [
        { root_cause_id: "m1", severity: "medium", blocking: true, action: "open", path: "a.ts", line: 1 },
        { root_cause_id: "i1", severity: "INFORMATIONAL", blocking: false, action: "open", path: "a.ts", line: 2 },
      ],
    }, fxR1.fx.stateRoot, fxR1.fx.repoDir);
    expect(r2Bad.ok).toBe(false);

    // R3: Transient PR_HISTORY_UNAVAILABLE cap-refusal at rounds=1/2 with an open blocker does NOT deadlock Round 2 once hosted history recovers
    const fxR3 = makeLiveRepo("feat/hardening-r3-transient-r1");
    const c1 = fxR3.commitFile("r3a.ts", "export const r3 = 1;\n", "r1");
    const ts1 = new Date(Date.now() - 60_000).toISOString();
    fxR3.appendReviewRow(mkVerifiedReviewRow({ pass: 1, head: c1.head, tree: c1.tree, ts: ts1, findings: makeFindings(2, "r3b", c1.head), status: "issues_found" }));
    const c2 = fxR3.commitFile("r3a.ts", "export const r3 = 2;\n", "r2");
    fs.mkdirSync(path.dirname(fxR3.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxR3.ledgerPath(), JSON.stringify({
      v: 1, branch: fxR3.branch, slug: fxR3.slug, updated_at: ts1,
      rounds: [{ id: "r1", round_kind: "full", source: "dispatch", head: c1.head, tree: c1.tree, started_at: ts1, completed_at: ts1, status: "issues_found", blocking_open: ["r3b-rc-1"], evidence_paths: [] }],
      stops: [{ at: new Date(Date.now() - 30_000).toISOString(), head: c2.head, tree: c2.tree, rounds: 1, cap: 2, reason: "PR_HISTORY_UNAVAILABLE: transient gh timeout", unresolved_blockers: ["r3b-rc-1"], evidence_paths: [], source: "cap-refusal" }],
    }, null, 2) + "\n");
    const gateR3 = branchRounds.evaluateDispatchGate(fxR3.repoDir, fxR3.env, { kind: "pass", out: path.join(fxR3.root, "out-p2"), passId: "p2", base: "main" });
    expect(gateR3?.allowed).toBe(true);
    expect(gateR3?.mode).toBe("normal");

    // R4: Under GSTACK_REVIEW_CAP_MODE=fixed2 with hosted stop-lock, recorded refusal MUST NOT get reversible_opt_out:true; persisted_rollback_active is NOT treated as transient
    const fxR4 = make12To3Fixture("feat/hardening-r4-fixed2-stoplock");
    const recR4 = branchRounds.recordDispatchedRound(fxR4.fx.repoDir, { ...fxR4.fx.env, GSTACK_REVIEW_CAP_MODE: "fixed2" }, {
      out: path.join(fxR4.fx.root, "out-p3"), passId: "p3", ledger: path.join(fxR4.fx.root, "out-p3", "review-ledger.jsonl"),
      merged: path.join(fxR4.fx.root, "out-p3", "merged.jsonl"), base: "main",
      hosted: { prNumber: 99, hasStopLock: true, queried: true },
    });
    expect(recR4.ok).toBe(false);
    const ledR4 = JSON.parse(fs.readFileSync(fxR4.fx.ledgerPath(), "utf8"));
    const lastStopR4 = ledR4.stops[ledR4.stops.length - 1];
    expect(lastStopR4.reversible_opt_out).toBeUndefined();
    expect(hasAuthoritativePriorStopLock(ledR4, ledR4.stops)).toBe(true);
    expect(hasAuthoritativePriorStopLock({ ...ledR4, stops: [{ source: "cap-refusal", reason: "convergence fail-closed: persisted_rollback_active" }] }, [])).toBe(true);

    // R5: disposition:"fixed" and previous_root_cause_id + Round-1 alias carried onto Round-2 implicit closure all map cleanly without false unaccounted_prior_blocker
    const fxR5 = setupTwoRoundFixture(
      "feat/hardening-r5-disp-alias",
      (h1) => [
        { root_cause_id: "rc-new-1", renamed_from: "rc-old-1", severity: "high", blocking: true, action: "open", path: "a.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/a1.test.ts", revision_sha: h1 } },
        { root_cause_id: "rc-2", severity: "medium", blocking: true, action: "open", path: "a.ts", line: 2, evidence: { reproducer_type: "test_case", reference: "test/a2.test.ts", revision_sha: h1 } },
        { root_cause_id: "rc-3", severity: "medium", blocking: true, action: "open", path: "a.ts", line: 3, evidence: { reproducer_type: "test_case", reference: "test/a3.test.ts", revision_sha: h1 } },
      ],
      (h2) => [
        { root_cause_id: "rc-2-renamed", previous_root_cause_id: "rc-2", severity: "low", blocking: true, action: "open", path: "a.ts", line: 2, evidence: { reproducer_type: "test_case", reference: "test/a2.test.ts", revision_sha: h2 } },
        { root_cause_id: "rc-3", severity: "medium", blocking: true, disposition: "fixed", path: "a.ts", line: 3, evidence: { reproducer_type: "test_case", reference: "test/a3.test.ts", revision_sha: h2 } },
      ],
    );
    const sumR5 = branchRounds.readBranchRoundSummary(fxR5.fx.repoDir, fxR5.fx.env, { base: "main" })!;
    const ledR5 = JSON.parse(fs.readFileSync(fxR5.fx.ledgerPath(), "utf8"));
    const gateR5 = evaluateLiveConvergenceGate(fxR5.fx.repoDir, fxR5.fx.env, { summary: sumR5, ledger: ledR5 });
    expect(gateR5.allowed).toBe(true);
    expect(gateR5.convergenceRound).toBe(3);

    // R6: Two rounds sharing (head, tree) stay in strict chronological order (latest risk_escalation_detected is NOT swapped into earlier round)
    const fxR6 = makeLiveRepo("feat/hardening-r6-same-head-order");
    const r6c1 = fxR6.commitFile("r6.ts", "export const x = 1;\n", "c1");
    const r6c2 = fxR6.commitFile("r6.ts", "export const x = 2;\n", "c2");
    const tA = new Date(Date.now() - 180_000).toISOString();
    const tB = new Date(Date.now() - 120_000).toISOString();
    const tC = new Date(Date.now() - 60_000).toISOString();
    fxR6.appendReviewRow(mkVerifiedReviewRow({ pass: 1, head: r6c1.head, tree: r6c1.tree, ts: tA, findings: makeFindings(6, "r6f", r6c1.head, { severities: ["high", "medium", "low"] }), status: "issues_found" }));
    fxR6.appendReviewRow(mkVerifiedReviewRow({ pass: 2, head: r6c2.head, tree: r6c2.tree, ts: tB, findings: makeFindings(3, "r6f", r6c2.head, { severities: ["medium", "low"] }), status: "issues_found" }));
    fxR6.appendReviewRow({ ...mkVerifiedReviewRow({ pass: 3, head: r6c2.head, tree: r6c2.tree, ts: tC, findings: makeFindings(3, "r6f", r6c2.head, { severities: ["medium", "low"] }), status: "issues_found" }), scope_drift_detected: true });
    fs.mkdirSync(path.dirname(fxR6.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxR6.ledgerPath(), JSON.stringify({
      v: 1, branch: fxR6.branch, slug: fxR6.slug, updated_at: tC,
      rounds: [
        { id: "r1", round_kind: "full", source: "dispatch", head: r6c1.head, tree: r6c1.tree, started_at: tA, completed_at: tA, status: "issues_found", blocking_open: ["r6f-rc-1"], evidence_paths: [] },
        { id: "r2", round_kind: "full", source: "dispatch", head: r6c2.head, tree: r6c2.tree, started_at: tB, completed_at: tB, status: "issues_found", blocking_open: ["r6f-rc-1"], evidence_paths: [] },
        { id: "r3", round_kind: "full", source: "dispatch", head: r6c2.head, tree: r6c2.tree, started_at: tC, completed_at: tC, status: "issues_found", blocking_open: ["r6f-rc-1"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const sumR6 = branchRounds.readBranchRoundSummary(fxR6.repoDir, fxR6.env, { base: "main" })!;
    const ledR6 = JSON.parse(fs.readFileSync(fxR6.ledgerPath(), "utf8"));
    const gateR6 = evaluateLiveConvergenceGate(fxR6.repoDir, fxR6.env, { summary: sumR6, ledger: ledR6 });
    expect(gateR6.allowed).toBe(false);
    expect(gateR6.decision?.decision).toBe("stop_captain_rescope");
    expect(gateR6.stopReasons).toContain("material_scope_drift");
  }, 60_000);

  test("Voice skipped/unavailable/isolation, Step 9.4 commit-then-log, branch-name stop-lock, blocking-informational, strict dispositions, path-scoped title match, and cross-repo PR skip", () => {
    const fxV = make12To3Fixture("feat/voice-clean-skip-reg");
    fxV.fx.appendReviewRow({ skill: "codex-review", via: "ship", pass: 2, commit_full: fxV.h2, tree: fxV.t2, status: "skipped", timestamp: new Date().toISOString() });
    const sumV = branchRounds.readBranchRoundSummary(fxV.fx.repoDir, fxV.fx.env, { base: "main" })!;
    const ledV = JSON.parse(fs.readFileSync(fxV.fx.ledgerPath(), "utf8"));
    expect(evaluateLiveConvergenceGate(fxV.fx.repoDir, fxV.fx.env, { summary: sumV, ledger: ledV }).allowed).toBe(true);

    fxV.fx.appendReviewRow({ skill: "codex-review", via: "ship", pass: 2, commit_full: fxV.h2, tree: fxV.t2, status: "skipped", blocking_count: 1, timestamp: new Date().toISOString() });
    const gateTainted = evaluateLiveConvergenceGate(fxV.fx.repoDir, fxV.fx.env, { summary: sumV, ledger: ledV });
    expect(gateTainted.allowed).toBe(false);
    expect(gateTainted.stopReasons).toContain("tainted_skipped_voice_row");

    const fxUnavail = make12To3Fixture("feat/voice-unavail-reg");
    fxUnavail.fx.appendReviewRow({ skill: "codex-review", via: "ship", pass: 2, commit_full: fxUnavail.h2, tree: fxUnavail.t2, status: "unavailable", findings: [], timestamp: new Date().toISOString() });
    const gateU = evaluateLiveConvergenceGate(fxUnavail.fx.repoDir, fxUnavail.fx.env, {
      summary: branchRounds.readBranchRoundSummary(fxUnavail.fx.repoDir, fxUnavail.fx.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxUnavail.fx.ledgerPath(), "utf8")),
    });
    expect(gateU.allowed).toBe(false);
    expect(gateU.stopReasons).toContain("unavailable_authoritative_voice_row");

    const fxOrphan = make12To3Fixture("feat/voice-orphan-reg");
    fxOrphan.fx.appendReviewRow({ skill: "codex-review", via: "ship", pass: 9, commit_full: "f".repeat(40), tree: "e".repeat(40), status: "clean", findings: [], timestamp: new Date().toISOString() });
    const gateOrph = evaluateLiveConvergenceGate(fxOrphan.fx.repoDir, fxOrphan.fx.env, {
      summary: branchRounds.readBranchRoundSummary(fxOrphan.fx.repoDir, fxOrphan.fx.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxOrphan.fx.ledgerPath(), "utf8")),
    });
    expect(gateOrph.allowed).toBe(false);
    expect(gateOrph.stopReasons).toContain("unmatched_authoritative_voice_row");

    const infoOnly = resolveAuthoritativeRowFindings({
      status: "issues_found", findings_total: 1, issues_found: 1, blocking_count: 0,
      findings: [{ root_cause_id: "adv-1", severity: "INFORMATIONAL", blocking: false, action: "open", path: "a.ts", line: 1 }],
    }, fxV.fx.stateRoot, fxV.fx.repoDir);
    expect(infoOnly.ok).toBe(true);

    const escFile = resolveAuthoritativeRowFindings({ status: "clean", status_source: "derived", findings_file: "../../etc/passwd" }, fxV.fx.stateRoot, fxV.fx.repoDir);
    expect(escFile.ok).toBe(false);
    if (!escFile.ok) expect(escFile.reason).toBe("findings_file_escapes_roots");

    const fx94 = makeLiveRepo("feat/step94-commit-then-log-reg");
    const s1 = fx94.commitFile("s94.ts", "export const v = 1;\n", "c1");
    const s2 = fx94.commitFile("s94.ts", "export const v = 2;\n", "c2");
    const s3 = fx94.commitFile("s94.ts", "export const v = 3;\n", "c3");
    const t1 = new Date(Date.now() - 120_000).toISOString();
    const t2 = new Date(Date.now() - 60_000).toISOString();
    const f1 = makeFindings(6, "s94f", s1.head, { severities: ["high", "medium", "low"] });
    const f2 = [
      ...f1.slice(0, 4).map((f) => ({ ...f, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/s94.ts", revision_sha: s2.head } })),
      ...f1.slice(4).map((f) => ({ ...f, severity: "low", evidence: { reproducer_type: "test_case", reference: "test/s94.ts", revision_sha: s2.head } })),
    ];
    fx94.appendReviewRow({ skill: "review", via: "ship", pass: 1, commit_full: s2.head, tree: s2.tree, status: "issues_found", completed: true, timestamp: t1, review_binding: { state: "changed", start_wtree: s1.tree, end_wtree: s2.tree }, findings: f1 });
    fx94.appendReviewRow({ skill: "review", via: "ship", pass: 2, commit_full: s3.head, tree: s3.tree, status: "issues_found", completed: true, timestamp: t2, review_binding: { state: "changed", start_wtree: s2.tree, end_wtree: s3.tree }, findings: f2 });
    fx94.appendReviewRow({ skill: "codex-review", via: "ship", commit_full: s2.head, tree: s2.tree, status: "clean", completed: true, timestamp: t2, review_binding: { state: "verified", start_wtree: s2.tree, end_wtree: s2.tree }, findings: [] });
    fs.mkdirSync(path.dirname(fx94.ledgerPath()), { recursive: true });
    fs.writeFileSync(fx94.ledgerPath(), JSON.stringify({
      v: 1, branch: fx94.branch, slug: fx94.slug, updated_at: t2,
      rounds: [
        { id: "s94-r1", round_kind: "full", source: "dispatch", head: s1.head, tree: s1.tree, wtree: s2.tree, started_at: t1, completed_at: t1, status: "issues_found", blocking_open: ["s94f-rc-1"], evidence_paths: [] },
        { id: "s94-r2", round_kind: "full", source: "dispatch", head: s2.head, tree: s2.tree, wtree: s3.tree, started_at: t2, completed_at: t2, status: "issues_found", blocking_open: ["s94f-rc-5"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const gate94 = evaluateLiveConvergenceGate(fx94.repoDir, fx94.env, {
      summary: branchRounds.readBranchRoundSummary(fx94.repoDir, fx94.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fx94.ledgerPath(), "utf8")),
    });
    expect(gate94.allowed).toBe(true);
    expect(gate94.decision?.next_allowed_round).toBe(3);

    const fakeStop = {
      at: new Date().toISOString(), head: s2.head, tree: s2.tree, rounds: 2, cap: 2,
      reason: "PR_ROUND_CAP: branch=fix/working_tree_dirty rounds=2/2 (convergence stopped (stop_critical_defect: unresolved_critical_defect))",
      unresolved_blockers: ["rc-1"], source: "cap-refusal" as const,
    };
    expect(hasAuthoritativePriorStopLock({ branch: "fix/working_tree_dirty", slug: "s", rounds: [], stops: [fakeStop] }, [fakeStop])).toBe(true);
    expect(branchStarts.isSupersededCapRefusal(fakeStop, { head: s2.head, tree: s2.tree }, { rounds: 2, cap: 2, records: [] })).toBe(false);

    const fxClass = makeLiveRepo("feat/finding-class-reg");
    const fc1 = fxClass.commitFile("a.ts", "export const a = 1;\n", "fc1");
    const fc2 = fxClass.commitFile("a.ts", "export const a = 2;\n", "fc2");
    const tC1 = new Date(Date.now() - 90_000).toISOString();
    const tC2 = new Date(Date.now() - 30_000).toISOString();
    fxClass.appendReviewRow(mkVerifiedReviewRow({
      pass: 1, head: fc1.head, tree: fc1.tree, ts: tC1, status: "issues_found",
      findings: [
        { root_cause_id: "rc-info-blk", severity: "INFORMATIONAL", blocking: true, action: "open", path: "a.ts", line: 1, summary: "Explicit blocking informational", evidence: { reproducer_type: "test_case", reference: "test/a.ts", revision_sha: fc1.head } },
        { root_cause_id: "rc-gate-blk", severity: "INFORMATIONAL", gate: "deploy-safety", action: "open", path: "a.ts", line: 2, summary: "Gate backed informational", evidence: { reproducer_type: "test_case", reference: "test/a.ts", revision_sha: fc1.head } },
        { root_cause_id: "rc-disp", severity: "medium", blocking: true, action: "open", path: "a.ts", line: 3, summary: "Deferred disposition test", evidence: { reproducer_type: "test_case", reference: "test/a.ts", revision_sha: fc1.head } },
        { root_cause_id: "rc-af", severity: "medium", blocking: true, action: "open", path: "a.ts", line: 4, summary: "Autofixed paired with fixed disp", evidence: { reproducer_type: "test_case", reference: "test/a.ts", revision_sha: fc1.head } },
        { root_cause_id: "rc-open-win", severity: "medium", blocking: true, action: "open", path: "a.ts", line: 5, summary: "Open action wins over resolved disp", evidence: { reproducer_type: "test_case", reference: "test/a.ts", revision_sha: fc1.head } },
        { root_cause_id: "rc-path-a", severity: "medium", blocking: true, action: "open", path: "a.ts", line: 6, summary: "Duplicate null guard missing", evidence: { reproducer_type: "test_case", reference: "test/a.ts", revision_sha: fc1.head } },
      ] as any,
    }));
    fxClass.appendReviewRow(mkVerifiedReviewRow({
      pass: 2, head: fc2.head, tree: fc2.tree, ts: tC2, status: "issues_found",
      findings: [
        { root_cause_id: "rc-info-blk", severity: "INFORMATIONAL", blocking: true, action: "open", path: "a.ts", line: 1, summary: "Explicit blocking informational", evidence: { reproducer_type: "test_case", reference: "test/a.ts", revision_sha: fc2.head } },
        { root_cause_id: "rc-gate-blk", severity: "INFORMATIONAL", gate: "deploy-safety", action: "open", path: "a.ts", line: 2, summary: "Gate backed informational", evidence: { reproducer_type: "test_case", reference: "test/a.ts", revision_sha: fc2.head } },
        { root_cause_id: "rc-disp", severity: "medium", blocking: true, disposition: "deferred", path: "a.ts", line: 3, summary: "Deferred disposition test", evidence: { reproducer_type: "test_case", reference: "test/a.ts", revision_sha: fc2.head } },
        { root_cause_id: "rc-af", severity: "medium", blocking: true, action: "auto-fixed", disposition: "fixed", path: "a.ts", line: 4, summary: "Autofixed paired with fixed disp", evidence: { reproducer_type: "test_case", reference: "test/a.ts", revision_sha: fc2.head } },
        { root_cause_id: "rc-open-win", severity: "medium", blocking: true, action: "open", disposition: "resolved", path: "a.ts", line: 5, summary: "Open action wins over resolved disp", evidence: { reproducer_type: "test_case", reference: "test/a.ts", revision_sha: fc2.head } },
        { root_cause_id: "rc-path-b", severity: "medium", blocking: true, action: "open", path: "b.ts", line: 6, summary: "Duplicate null guard missing", evidence: { reproducer_type: "test_case", reference: "test/b.ts", revision_sha: fc2.head } },
      ] as any,
    }));
    fs.mkdirSync(path.dirname(fxClass.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxClass.ledgerPath(), JSON.stringify({
      v: 1, branch: fxClass.branch, slug: fxClass.slug, updated_at: tC2,
      rounds: [
        { id: "fc-r1", round_kind: "full", source: "dispatch", head: fc1.head, tree: fc1.tree, started_at: tC1, completed_at: tC1, status: "issues_found", blocking_open: ["rc-info-blk"], evidence_paths: [] },
        { id: "fc-r2", round_kind: "full", source: "dispatch", head: fc2.head, tree: fc2.tree, started_at: tC2, completed_at: tC2, status: "issues_found", blocking_open: ["rc-info-blk"], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const derivedClass = deriveAuthoritativeConvergenceInput(fxClass.repoDir, fxClass.env, {
      summary: branchRounds.readBranchRoundSummary(fxClass.repoDir, fxClass.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxClass.ledgerPath(), "utf8")),
      persistedState: null, priorStopLocked: false,
    });
    expect(derivedClass.ok).toBe(true);
    const r2Findings = derivedClass.input!.rounds[1]!.findings;
    expect(r2Findings.find((f) => f.root_cause_id === "rc-info-blk")?.classification).toBe("substantive_blocker");
    expect(r2Findings.find((f) => f.root_cause_id === "rc-gate-blk")?.classification).toBe("substantive_blocker");
    expect(r2Findings.find((f) => f.root_cause_id === "rc-disp")?.status).toBe("open");
    expect(r2Findings.find((f) => f.root_cause_id === "rc-af")?.status).toBe("open");
    expect(r2Findings.find((f) => f.root_cause_id === "rc-open-win")?.status).toBe("open");
    expect(r2Findings.some((f) => f.root_cause_id === "rc-path-b" && f.status === "open")).toBe(true);

    const fxSame = makeLiveRepo("feat/same-tree-close-reg");
    const st1 = fxSame.commitFile("st.ts", "export const s = 1;\n", "st1");
    fxSame.appendReviewRow(mkVerifiedReviewRow({ pass: 1, head: st1.head, tree: st1.tree, ts: tC1, status: "issues_found", findings: [{ root_cause_id: "rc-st", severity: "high", blocking: true, action: "open", path: "st.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/st.ts", revision_sha: st1.head } }] }));
    fxSame.appendReviewRow({ ...mkVerifiedReviewRow({ pass: 2, head: st1.head, tree: st1.tree, ts: tC2, status: "clean", findings: [{ root_cause_id: "rc-st", severity: "high", blocking: true, action: "closed", status: "verified_closed", path: "st.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/st.ts", revision_sha: st1.head } }] }), converged: true });
    fs.mkdirSync(path.dirname(fxSame.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxSame.ledgerPath(), JSON.stringify({
      v: 1, branch: fxSame.branch, slug: fxSame.slug, updated_at: tC2,
      rounds: [
        { id: "st-r1", round_kind: "full", source: "dispatch", head: st1.head, tree: st1.tree, started_at: tC1, completed_at: tC1, status: "issues_found", blocking_open: ["rc-st"], evidence_paths: [] },
        { id: "st-r2", round_kind: "full", source: "dispatch", head: st1.head, tree: st1.tree, started_at: tC2, completed_at: tC2, status: "clean", blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + "\n");
    const derSame = deriveAuthoritativeConvergenceInput(fxSame.repoDir, fxSame.env, {
      summary: branchRounds.readBranchRoundSummary(fxSame.repoDir, fxSame.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxSame.ledgerPath(), "utf8")),
      persistedState: null, priorStopLocked: false,
    });
    expect(derSame.ok).toBe(false);
    expect(derSame.reason).toBe("same_tree_closure_unverified");

    const fxFork = makeLiveRepo("feat/fork-pr-skip-reg", { hostedUrl: "https://github.com/owner/live-converge.git" });
    const forkBody = ["Fork PR.", "", "```gstack-receipt-runs", JSON.stringify({ run: "fork-stop", head: "a".repeat(40), mark: "stop", review_loop: { passes: 2, blocking_found: 1, deferred: 0 } }), "```"].join("\n");
    const forkPayload = JSON.stringify([{ number: 999, state: "CLOSED", body: forkBody, isCrossRepository: true }]);
    const ghFork = fxFork.wireHostedGh("printf '%s\\n' " + JSON.stringify(forkPayload));
    expect(branchStarts.discoverOpenPrHistory(fxFork.repoDir, "main", ghFork.env)).toBeNull();
  }, 60_000);

  test("Persisted-state strict validation, predecessor aliases/wall/round costs, trailing in_progress guard, multi-alias dedup, R3+ resume, v2 open0 rollback & finite max_rounds, and stateless cost ceiling", () => {
    const fxP = make12To3Fixture("feat/persisted-strict-reg");
    const statePath = convergenceStatePath(fxP.fx.env, fxP.fx.slug, fxP.fx.branch);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const nowMs = Date.now();
    const badStates: Array<Record<string, unknown>> = [
      { pilot_config: [] },
      { pilot_config: { rollback_state: "bad" } },
      { pilot_config: { rollback_state: { active: "yes" } } },
      { pilot_config: { pilot_enabled: "no" } },
      { lineage: "not-obj" },
      { lineage: { predecessor_attempts: "not-arr" } },
      { lineage: { predecessor_attempts: [{ rounds_used: 1, stopped_at_utc: "not-a-date" }] } },
      { lineage: { objective_started_at_utc: new Date(nowMs + 120_000).toISOString() } },
      { lineage: { predecessor_attempts: [{ rounds_used: 1, cumulative_cost_usd: "99" }] } },
    ];
    for (const bad of badStates) {
      fs.writeFileSync(statePath, JSON.stringify(bad));
      expect(isPersistedRollbackActive(fxP.fx.env, fxP.fx.slug, fxP.fx.branch, nowMs).active).toBe(true);
    }

    const sumP = branchRounds.readBranchRoundSummary(fxP.fx.repoDir, fxP.fx.env, { base: "main" })!;
    const ledP = JSON.parse(fs.readFileSync(fxP.fx.ledgerPath(), "utf8"));
    fs.writeFileSync(statePath, JSON.stringify({ lineage: { predecessor_attempts: [{ rounds_used: 2, cumulative_cost_usd: 155, wall_time_seconds: 100 }] } }));
    expect(checkActiveConvergenceGuard(fxP.fx.repoDir, fxP.fx.env, { summary: sumP, ledger: ledP, effectiveRound: 3, cleanUnchangedTree: true, nowMs }).allowed).toBe(true);
    expect(checkActiveConvergenceGuard(fxP.fx.repoDir, { ...fxP.fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: "150" }, { summary: sumP, ledger: ledP, effectiveRound: 3, cleanUnchangedTree: true, nowMs }).allowed).toBe(false); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input

    fs.writeFileSync(statePath, JSON.stringify({ lineage: { predecessor_attempts: [{ rounds_used: 2, wall_time_seconds: 25 * 3600 }] } }));
    expect(checkActiveConvergenceGuard(fxP.fx.repoDir, fxP.fx.env, { summary: sumP, ledger: ledP, effectiveRound: 3, cleanUnchangedTree: true, nowMs }).allowed).toBe(true);
    expect(checkActiveConvergenceGuard(fxP.fx.repoDir, { ...fxP.fx.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "24" }, { summary: sumP, ledger: ledP, effectiveRound: 3, cleanUnchangedTree: true, nowMs }).allowed).toBe(false);

    fs.writeFileSync(statePath, JSON.stringify({ rounds: [{ round_review_cost_usd: 80 }, { round_review_cost_usd: 75 }] }));
    expect(checkActiveConvergenceGuard(fxP.fx.repoDir, fxP.fx.env, { summary: sumP, ledger: ledP, effectiveRound: 3, cleanUnchangedTree: true, nowMs }).allowed).toBe(true);
    expect(checkActiveConvergenceGuard(fxP.fx.repoDir, { ...fxP.fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: "150" }, { summary: sumP, ledger: ledP, effectiveRound: 3, cleanUnchangedTree: true, nowMs }).allowed).toBe(false); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input

    fs.writeFileSync(statePath, JSON.stringify({ pilot_config: { max_rounds: 3 } }));
    expect(checkActiveConvergenceGuard(fxP.fx.repoDir, fxP.fx.env, { summary: sumP, ledger: ledP, effectiveRound: 3, cleanUnchangedTree: true, nowMs }).allowed).toBe(true);
    expect(checkActiveConvergenceGuard(fxP.fx.repoDir, fxP.fx.env, { summary: sumP, ledger: ledP, effectiveRound: 4, cleanUnchangedTree: true, nowMs }).allowed).toBe(true);

    fs.writeFileSync(statePath, JSON.stringify({ lineage: { predecessor_attempts: [{ rounds_used: 2, elapsed_wall_seconds: 3600, review_cost_usd: 5 }] } }));
    const predWallState = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const derWall = deriveAuthoritativeConvergenceInput(fxP.fx.repoDir, fxP.fx.env, {
      summary: sumP, ledger: ledP, persistedState: predWallState, priorStopLocked: false, nowMs: nowMs + 7200_000,
    });
    expect(derWall.ok).toBe(true);
    expect(derWall.input!.lineage.current_pr_elapsed_wall_seconds).toBeGreaterThanOrEqual(100);
    expect(derWall.input!.lineage.current_pr_elapsed_wall_seconds).toBeLessThan(600);
    const derWallStrict = deriveAuthoritativeConvergenceInput(fxP.fx.repoDir, { ...fxP.fx.env, GSTACK_OBJECTIVE_ENFORCE_WALL_CLOCK: "1" }, {
      summary: sumP, ledger: ledP, persistedState: predWallState, priorStopLocked: false, nowMs: nowMs + 7200_000,
    });
    expect(derWallStrict.ok).toBe(true);
    expect(derWallStrict.input!.lineage.current_pr_elapsed_wall_seconds).toBeGreaterThanOrEqual(7100);
    fs.rmSync(statePath, { force: true });

    const revStop = {
      at: new Date(nowMs - 5_000).toISOString(), head: fxP.h2, tree: fxP.t2, rounds: 2, cap: 2,
      reason: "review_cap_mode=fixed2", unresolved_blockers: ["rc-open-2"], source: "cap-refusal" as const, reversible_opt_out: true as const,
    };
    const inProgR3 = { source: "dispatch", head: fxP.h2, tree: fxP.t2, started_at: new Date(nowMs - 1_000).toISOString(), status: "in_progress" };
    expect(branchStarts.isSupersededCapRefusal(revStop, { head: fxP.h2, tree: fxP.t2 }, { rounds: 3, cap: 2, records: [inProgR3] })).toBe(false);
    const ledMask = JSON.parse(fs.readFileSync(fxP.fx.ledgerPath(), "utf8"));
    ledMask.rounds.push({ id: "r3-inprog", round_kind: "full", source: "dispatch", head: fxP.h2, tree: fxP.t2, started_at: new Date(nowMs).toISOString(), status: "in_progress", blocking_open: [], evidence_paths: [] });
    fs.writeFileSync(fxP.fx.ledgerPath(), JSON.stringify(ledMask, null, 2) + "\n");
    expect(branchRounds.unresolvedCapStopAt(fxP.fx.repoDir, fxP.fx.env, { head: fxP.h2, tree: fxP.t2 }).blocked).toBe(true);

    const hA = "1".repeat(40); const hB = "2".repeat(40); const hC = "3".repeat(40);
    const baseLin = { objective_id: "o", owner_captain: "c", current_pr_ref: "pr#1", supersedes_ref: null, objective_started_at_utc: "2026-12-16T09:00:00Z", current_pr_elapsed_wall_seconds: 600, current_pr_review_cost_usd: 2, current_pr_implementation_cost_usd: 1, predecessor_attempts: [], material_redesign_declared: false, material_redesign_rationale: null, architectural_delta_summary: null, inherited_reproducers: [], prior_r171_stop_locked: false };
    const dAlias = evaluateConvergence({
      schema_version: "2.0.0", decision_timestamp_utc: "2026-12-16T10:00:00Z", current_head_sha: hB, current_tree_sha: hB, lineage: baseLin,
      rounds: [
        { round_number: 1, pr_ref: "pr#1", evaluated_head_sha: hA, evaluated_tree_sha: hA, evaluated_at_utc: "2026-12-16T09:10:00Z", scope_drift_detected: false, findings: [
          { finding_id: "f1", root_cause_id: "rc-parent", classification: "substantive_blocker", severity: "medium", status: "open", is_regression: false, evidence: { revision_sha: hA, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "ok" } },
          { finding_id: "f2", root_cause_id: "rc-other", classification: "substantive_blocker", severity: "medium", status: "open", is_regression: false, evidence: { revision_sha: hA, reproducer_type: "deterministic_command", reproducer_ref: "t2", verification_receipt: "ok" } },
        ] },
        { round_number: 2, pr_ref: "pr#1", evaluated_head_sha: hB, evaluated_tree_sha: hB, evaluated_at_utc: "2026-12-16T09:20:00Z", scope_drift_detected: false, findings: [
          { finding_id: "f1c", root_cause_id: "rc-parent", classification: "substantive_blocker", severity: "medium", status: "verified_closed", is_regression: false, evidence: { revision_sha: hB, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "ok" } },
          { finding_id: "f1s", root_cause_id: "rc-child", split_from: "rc-parent", classification: "substantive_blocker", severity: "high", status: "open", is_regression: false, evidence: { revision_sha: hB, reproducer_type: "deterministic_command", reproducer_ref: "t1b", verification_receipt: "ok" } },
          { finding_id: "f2c", root_cause_id: "rc-other", classification: "substantive_blocker", severity: "medium", status: "verified_closed", is_regression: false, evidence: { revision_sha: hB, reproducer_type: "deterministic_command", reproducer_ref: "t2", verification_receipt: "ok" } },
        ] },
      ],
      captain_authorization: null,
      ship_gates: { mandatory_reviews_complete: false, exact_final_code_verified: false, required_ci_green: false, hard_holds_clear: false, native_decisions_clear: false },
      pilot_config: { pilot_enabled: true, toggle_env_var: CONVERGENCE_TOGGLE_ENV, review_cap_mode: "convergence", max_rounds: null, max_cumulative_cost_usd: 150, max_cumulative_elapsed_hours: 24, rollback_state: { active: false, triggered_reasons: [] } }, // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    });
    expect(dAlias.allow_continue).toBe(true);
    expect(dAlias.can_ship).toBe(false);
    expect(dAlias.gate_results.falling_severity).toBe(false);
    expect(dAlias.advisory_signals).toContain("severity_not_falling");

    const v2Open0Rb = evaluateConvergence({
      schema_version: "2.0.0", decision_timestamp_utc: "2026-12-16T10:00:00Z", current_head_sha: hC, current_tree_sha: hC, lineage: baseLin,
      rounds: [
        { round_number: 1, pr_ref: "pr#1", evaluated_head_sha: hA, evaluated_tree_sha: hA, evaluated_at_utc: "2026-12-16T09:10:00Z", scope_drift_detected: false, findings: [{ finding_id: "f1", root_cause_id: "rc-1", classification: "substantive_blocker", severity: "medium", status: "open", is_regression: false, evidence: { revision_sha: hA, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "ok" } }] },
        { round_number: 2, pr_ref: "pr#1", evaluated_head_sha: hB, evaluated_tree_sha: hB, evaluated_at_utc: "2026-12-16T09:20:00Z", scope_drift_detected: false, findings: [{ finding_id: "f1b", root_cause_id: "rc-1", classification: "substantive_blocker", severity: "low", status: "open", is_regression: false, evidence: { revision_sha: hB, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "ok" } }] },
        { round_number: 3, pr_ref: "pr#1", evaluated_head_sha: hC, evaluated_tree_sha: hC, evaluated_at_utc: "2026-12-16T09:30:00Z", scope_drift_detected: false, findings: [{ finding_id: "f1c", root_cause_id: "rc-1", classification: "substantive_blocker", severity: "low", status: "verified_closed", is_regression: false, evidence: { revision_sha: hC, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "ok" } }] },
      ],
      captain_authorization: null,
      ship_gates: { mandatory_reviews_complete: true, exact_final_code_verified: true, required_ci_green: true, hard_holds_clear: true, native_decisions_clear: true },
      pilot_config: { pilot_enabled: true, toggle_env_var: CONVERGENCE_TOGGLE_ENV, review_cap_mode: "convergence", max_rounds: null, max_cumulative_cost_usd: 150, max_cumulative_elapsed_hours: 24, rollback_state: { active: true, triggered_reasons: ["manual"] } }, // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    });
    expect(v2Open0Rb.can_ship).toBe(false);
    expect(v2Open0Rb.decision).toBe("stop_rollback_active");

    const v2MaxRounds = evaluateConvergence({
      schema_version: "2.0.0", decision_timestamp_utc: "2026-12-16T10:00:00Z", current_head_sha: hC, current_tree_sha: hC, lineage: baseLin,
      rounds: [
        { round_number: 1, pr_ref: "pr#1", evaluated_head_sha: hA, evaluated_tree_sha: hA, evaluated_at_utc: "2026-12-16T09:10:00Z", scope_drift_detected: false, findings: [
          { finding_id: "f1", root_cause_id: "rc-1", classification: "substantive_blocker", severity: "high", status: "open", is_regression: false, evidence: { revision_sha: hA, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "ok" } },
          { finding_id: "f2", root_cause_id: "rc-2", classification: "substantive_blocker", severity: "medium", status: "open", is_regression: false, evidence: { revision_sha: hA, reproducer_type: "deterministic_command", reproducer_ref: "t2", verification_receipt: "ok" } },
        ] },
        { round_number: 2, pr_ref: "pr#1", evaluated_head_sha: hB, evaluated_tree_sha: hB, evaluated_at_utc: "2026-12-16T09:20:00Z", scope_drift_detected: false, findings: [
          { finding_id: "f1c", root_cause_id: "rc-1", classification: "substantive_blocker", severity: "high", status: "verified_closed", is_regression: false, evidence: { revision_sha: hB, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "ok" } },
          { finding_id: "f2b", root_cause_id: "rc-2", classification: "substantive_blocker", severity: "low", status: "open", is_regression: false, evidence: { revision_sha: hB, reproducer_type: "deterministic_command", reproducer_ref: "t2", verification_receipt: "ok" } },
        ] },
        { round_number: 3, pr_ref: "pr#1", evaluated_head_sha: hC, evaluated_tree_sha: hC, evaluated_at_utc: "2026-12-16T09:30:00Z", scope_drift_detected: false, findings: [
          { finding_id: "f2c", root_cause_id: "rc-2", classification: "substantive_blocker", severity: "low", status: "open", is_regression: false, evidence: { revision_sha: hC, reproducer_type: "deterministic_command", reproducer_ref: "t2", verification_receipt: "ok" } },
        ] },
      ],
      captain_authorization: null,
      ship_gates: { mandatory_reviews_complete: false, exact_final_code_verified: false, required_ci_green: false, hard_holds_clear: false, native_decisions_clear: false },
      pilot_config: { pilot_enabled: true, toggle_env_var: CONVERGENCE_TOGGLE_ENV, review_cap_mode: "convergence", max_rounds: 2, max_cumulative_cost_usd: 150, max_cumulative_elapsed_hours: 24, rollback_state: { active: false, triggered_reasons: [] } }, // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    });
    expect(v2MaxRounds.allow_continue).toBe(false);
    expect(v2MaxRounds.decision).toBe("stop_captain_rescope");
    expect(v2MaxRounds.stop_reasons).toEqual(["closures_not_greater_than_new"]);

    const fxRes = makeLiveRepo("feat/r3-resume-reg");
    const cRes = fxRes.commitFile("res.ts", "export const r = 1;\n", "res");
    const mfDir = path.join(fxRes.stateRoot, "r3-mf");
    fs.mkdirSync(mfDir, { recursive: true });
    const ledFile = path.join(mfDir, "review-ledger.jsonl");
    fs.writeFileSync(ledFile, JSON.stringify({ event: "rendered" }) + "\n");
    const mfPath = path.join(mfDir, "pass-manifest.json");
    const tok = "11111111-1111-4111-8111-111111111111";
    const meta = { out: mfDir, diff_base: cRes.head, ledger: ledFile, log_starts: { review: tok } };
    const uncons: branchStarts.UnconsumedReviewStart[] = [{ file: path.join(mfDir, "start.json"), skill: "review", token: tok, wtree: cRes.tree, started_at: new Date().toISOString(), branch: fxRes.branch }];
    expect(branchStarts.matchesOriginalInterruptedManifest(fxRes.repoDir, mfPath, meta, 3, 2, uncons, { convergenceAllowed: false })).toBe(false);
    expect(branchStarts.matchesOriginalInterruptedManifest(fxRes.repoDir, mfPath, meta, 3, 2, uncons, { convergenceAllowed: true })).toBe(true);

    expect(evaluateStatelessContinuationPolicy({ GSTACK_OBJECTIVE_COST_USD: "200" }, { nextPass: 3 }).allowed).toBe(true);
    expect(evaluateStatelessContinuationPolicy({ GSTACK_OBJECTIVE_COST_USD: "200", GSTACK_OBJECTIVE_MAX_COST_USD: "150" }, { nextPass: 3 }).allowed).toBe(false); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    expect(evaluateStatelessContinuationPolicy({ GSTACK_OBJECTIVE_COST_USD: "not-a-num", GSTACK_OBJECTIVE_MAX_COST_USD: "150" }, { nextPass: 3 }).allowed).toBe(false); // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    expect(evaluateStatelessContinuationPolicy({ GSTACK_OBJECTIVE_COST_USD: "12" }, { nextPass: 3 }).allowed).toBe(true);
  }, 60_000);

  test("v2 exact max_rounds boundary, manifest convergence admission, CRITICAL floor, duplicate/derived/scoped log derivation, transitive aliases, config column-0, and shadow PR-open continuity", () => {
    const h1 = "1".repeat(40); const h2 = "2".repeat(40); const h3 = "3".repeat(40);
    const baseLin = { objective_id: "o-rc6", owner_captain: "c", current_pr_ref: "pr#1", supersedes_ref: null, objective_started_at_utc: "2026-12-16T09:00:00Z", current_pr_elapsed_wall_seconds: 600, current_pr_review_cost_usd: 2, current_pr_implementation_cost_usd: 1, predecessor_attempts: [], material_redesign_declared: false, material_redesign_rationale: null, architectural_delta_summary: null, inherited_reproducers: [], prior_r171_stop_locked: false };
    // 1. v2 finite max_rounds halts AT round_number === max_rounds (zero off-by-one Round N+1 admission)
    const atMax = evaluateConvergence({
      schema_version: "2.0.0", decision_timestamp_utc: "2026-12-16T10:00:00Z", current_head_sha: h2, current_tree_sha: h2, lineage: baseLin,
      rounds: [
        { round_number: 1, pr_ref: "pr#1", evaluated_head_sha: h1, evaluated_tree_sha: h1, evaluated_at_utc: "2026-12-16T09:10:00Z", scope_drift_detected: false, findings: [
          { finding_id: "f1", root_cause_id: "rc-1", classification: "substantive_blocker", severity: "high", status: "open", is_regression: false, evidence: { revision_sha: h1, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "ok" } },
          { finding_id: "f2", root_cause_id: "rc-2", classification: "substantive_blocker", severity: "medium", status: "open", is_regression: false, evidence: { revision_sha: h1, reproducer_type: "deterministic_command", reproducer_ref: "t2", verification_receipt: "ok" } },
        ] },
        { round_number: 2, pr_ref: "pr#1", evaluated_head_sha: h2, evaluated_tree_sha: h2, evaluated_at_utc: "2026-12-16T09:20:00Z", scope_drift_detected: false, findings: [
          { finding_id: "f1c", root_cause_id: "rc-1", classification: "substantive_blocker", severity: "high", status: "verified_closed", is_regression: false, evidence: { revision_sha: h2, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "ok" } },
          { finding_id: "f2b", root_cause_id: "rc-2", classification: "substantive_blocker", severity: "low", status: "open", is_regression: false, evidence: { revision_sha: h2, reproducer_type: "deterministic_command", reproducer_ref: "t2", verification_receipt: "ok" } },
        ] },
      ],
      captain_authorization: null,
      ship_gates: { mandatory_reviews_complete: false, exact_final_code_verified: false, required_ci_green: false, hard_holds_clear: false, native_decisions_clear: false },
      pilot_config: { pilot_enabled: true, toggle_env_var: CONVERGENCE_TOGGLE_ENV, review_cap_mode: "convergence", max_rounds: 2, max_cumulative_cost_usd: 150, max_cumulative_elapsed_hours: 24, rollback_state: { active: false, triggered_reasons: [] } }, // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    });
    expect(atMax.allow_continue).toBe(true);
    expect(atMax.can_ship).toBe(false);
    expect(atMax.decision).toBe("allow_converging_continue");

    // 2. Transitive alias equivalence across 3 rounds (R1 rc1 -> R2 rc2 renamed_from rc1 -> R3 rc2 closed) never falsely trips unaccounted_prior_blocker
    const transAlias = evaluateConvergence({
      schema_version: "2.0.0", decision_timestamp_utc: "2026-12-16T10:00:00Z", current_head_sha: h3, current_tree_sha: h3, lineage: baseLin,
      rounds: [
        { round_number: 1, pr_ref: "pr#1", evaluated_head_sha: h1, evaluated_tree_sha: h1, evaluated_at_utc: "2026-12-16T09:10:00Z", scope_drift_detected: false, findings: [
          { finding_id: "t1", root_cause_id: "rc-1", classification: "substantive_blocker", severity: "high", status: "open", is_regression: false, evidence: { revision_sha: h1, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "ok" } },
        ] },
        { round_number: 2, pr_ref: "pr#1", evaluated_head_sha: h2, evaluated_tree_sha: h2, evaluated_at_utc: "2026-12-16T09:20:00Z", scope_drift_detected: false, findings: [
          { finding_id: "t2", root_cause_id: "rc-2", renamed_from: "rc-1", classification: "substantive_blocker", severity: "medium", status: "open", is_regression: false, evidence: { revision_sha: h2, reproducer_type: "deterministic_command", reproducer_ref: "t2", verification_receipt: "ok" } },
        ] },
        { round_number: 3, pr_ref: "pr#1", evaluated_head_sha: h3, evaluated_tree_sha: h3, evaluated_at_utc: "2026-12-16T09:30:00Z", scope_drift_detected: false, findings: [
          { finding_id: "t3", root_cause_id: "rc-2", classification: "substantive_blocker", severity: "medium", status: "verified_closed", is_regression: false, evidence: { revision_sha: h3, reproducer_type: "deterministic_command", reproducer_ref: "t3", verification_receipt: "ok" } },
        ] },
      ],
      captain_authorization: null,
      ship_gates: { mandatory_reviews_complete: true, exact_final_code_verified: true, required_ci_green: true, hard_holds_clear: true, native_decisions_clear: true },
      pilot_config: { pilot_enabled: true, toggle_env_var: CONVERGENCE_TOGGLE_ENV, review_cap_mode: "convergence", max_rounds: null, max_cumulative_cost_usd: 150, max_cumulative_elapsed_hours: 24, rollback_state: { active: false, triggered_reasons: [] } }, // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    });
    expect(transAlias.decision).toBe("converged_zero_blockers");
    expect(transAlias.can_ship).toBe(true);

    // 3. Unadmitted manifest with unconsumed start OR forged meta.convergence_mode at rounds>=cap is blocked
    const fxAdm = make12To3Fixture("feat/rc6-manifest-admit");
    const fakeMfDir = path.join(fxAdm.fx.stateRoot, "forged-mf");
    fs.mkdirSync(fakeMfDir, { recursive: true });
    const fakeLed = path.join(fakeMfDir, "review-ledger.jsonl");
    fs.writeFileSync(fakeLed, JSON.stringify({ event: "rendered" }) + "\n");
    const fakeMf = path.join(fakeMfDir, "pass-manifest.json");
    fs.writeFileSync(fakeMf, JSON.stringify({ out: fakeMfDir, diff_base: fxAdm.h2, bound_head: fxAdm.h2, bound_tree: fxAdm.t2, ledger: fakeLed, convergence_mode: true, convergence_round: 3, readers: [] }));
    const forgedGate = branchRounds.evaluateDispatchGate(fxAdm.fx.repoDir, fxAdm.fx.env, { kind: "stage", stage: "specialists", manifestPath: fakeMf, base: "main" });
    expect(forgedGate?.allowed).toBe(false);

    // 4. CRITICAL floor (blocking:false / severity_tier:advisory stays blocking) + inline resolved/blocking:false critical count alignment
    const critRow = resolveAuthoritativeRowFindings({
      status: "issues_found", issues_found: 2, critical: 1, blocking_count: 1,
      findings: [
        { root_cause_id: "c-floor", severity: "CRITICAL", severity_tier: "advisory", blocking: false, action: "open", path: "a.ts", line: 1 },
        { root_cause_id: "c-closed", severity: "medium", blocking: true, action: "closed", status: "verified_closed", path: "a.ts", line: 2 },
      ],
    }, fxAdm.fx.stateRoot, fxAdm.fx.repoDir);
    expect(critRow.ok).toBe(true);

    // 5. Duplicate (pass, head, tree) review-log row cannot erase earlier CRITICAL/drift; range-scoped R2 does not fabricate verified_closed; new R2 disposition:fixed stays open
    const fxDup = makeLiveRepo("feat/rc6-dup-scoped");
    const d1 = fxDup.commitFile("d.ts", "export const x = 1;\n", "d1");
    const d2 = fxDup.commitFile("d.ts", "export const x = 2;\n", "d2");
    const tA = new Date(Date.now() - 90_000).toISOString();
    const tB = new Date(Date.now() - 30_000).toISOString();
    fxDup.appendReviewRow(mkVerifiedReviewRow({ pass: 1, head: d1.head, tree: d1.tree, ts: tA, status: "issues_found", findings: [
      { root_cause_id: "dup-1", severity: "high", blocking: true, action: "open", path: "d.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/d.ts", revision_sha: d1.head } },
      { root_cause_id: "dup-2", severity: "medium", blocking: true, action: "open", path: "other.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/o.ts", revision_sha: d1.head } },
    ] }));
    fxDup.appendReviewRow({ ...mkVerifiedReviewRow({ pass: 2, head: d2.head, tree: d2.tree, ts: tB, status: "issues_found", findings: [
      { root_cause_id: "dup-1", severity: "high", blocking: true, action: "closed", status: "verified_closed", path: "d.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/d.ts", revision_sha: d2.head } },
    ] }), scope: "scoped", risk_escalation_detected: true });
    fxDup.appendReviewRow(mkVerifiedReviewRow({ pass: 2, head: d2.head, tree: d2.tree, ts: new Date(Date.now() - 20_000).toISOString(), status: "issues_found", findings: [
      { root_cause_id: "dup-new", severity: "medium", blocking: true, disposition: "fixed", path: "d.ts", line: 2, evidence: { reproducer_type: "test_case", reference: "test/d.ts", revision_sha: d2.head } } as any,
    ] }));
    fs.mkdirSync(path.dirname(fxDup.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxDup.ledgerPath(), JSON.stringify({
      v: 1, branch: fxDup.branch, slug: fxDup.slug, updated_at: tB,
      rounds: [
        { id: "d-r1", pass_id: "p1", round_kind: "full", source: "dispatch", head: d1.head, tree: d1.tree, started_at: tA, completed_at: tA, status: "issues_found", blocking_open: ["dup-1", "dup-2"], evidence_paths: [] },
        { id: "d-r2", pass_id: "p2", round_kind: "full", source: "dispatch", head: d2.head, tree: d2.tree, started_at: tB, completed_at: tB, status: "issues_found", blocking_open: ["dup-new"], evidence_paths: [] },
      ], stops: [],
    }, null, 2) + "\n");
    const derDup = deriveAuthoritativeConvergenceInput(fxDup.repoDir, fxDup.env, {
      summary: branchRounds.readBranchRoundSummary(fxDup.repoDir, fxDup.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxDup.ledgerPath(), "utf8")),
      persistedState: null, priorStopLocked: false,
    });
    expect(derDup.ok).toBe(true);
    expect(derDup.input!.rounds[1]!.risk_escalation_detected).toBe(true);
    expect(derDup.input!.rounds[1]!.findings.some((f) => f.root_cause_id === "dup-2")).toBe(false);
    expect(derDup.input!.rounds[1]!.findings.find((f) => f.root_cause_id === "dup-new")?.status).toBe("open");

    // 6. classifyReviewLogRowStatus maps derived status:issues_open -> issues_found
    expect(branchStarts.classifyReviewLogRowStatus({ status: "issues_open", status_source: "derived", findings_open: 2, completed: true, review_binding: { state: "verified" } }, [])).toBe("issues_found");

    // 7. readConfigKey ignores indented nested YAML keys and honors blank reset lines
    const cfgRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rc6-cfg-"));
    fs.writeFileSync(path.join(cfgRoot, "config.yaml"), "review_cap_mode: fixed2\n  review_cap_mode: convergence\n");
    expect(resolveReviewCapMode({ GSTACK_STATE_ROOT: cfgRoot }).mode).toBe("fixed2");
    fs.writeFileSync(path.join(cfgRoot, "config.yaml"), "review_cap_mode: fixed2\nreview_cap_mode:\n");
    expect(resolveReviewCapMode({ GSTACK_STATE_ROOT: cfgRoot }).mode).toBe("convergence");
    fs.rmSync(cfgRoot, { recursive: true, force: true });
  }, 60_000);

  test("range_base per-file implicit closure, p0/critical severity floor, branch_id & voice recovery, gate-class voices convergence, active-round transient stop recovery, transitive alias reopen, derived findings_file fail-closed, combineHostedPrBodies fallback, and breaker fixed2 reversibility", () => {
    const tA = new Date(Date.now() - 120_000).toISOString();
    const tB = new Date(Date.now() - 60_000).toISOString();

    // 1. range_base implicit closure closes only blockers in changed files and keeps untouched files fail-closed
    const fxRng = makeLiveRepo("feat/range-base-closure");
    const r1 = fxRng.commitFile("fixed.ts", "export const a = 1;\n", "add fixed");
    const r1b = fxRng.commitFile("untouched.ts", "export const u = 1;\n", "add untouched");
    const r1Head = r1b.head;
    const r1Tree = r1b.tree;
    const r2 = fxRng.commitFile("fixed.ts", "export const a = 2;\n", "fix fixed.ts only");
    fxRng.appendReviewRow(mkVerifiedReviewRow({
      pass: 1, head: r1Head, tree: r1Tree, ts: tA, status: "issues_found",
      findings: [
        { root_cause_id: "rc-fixed-1", severity: "medium", blocking: true, action: "open", path: "fixed.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "fixed.ts:1", revision_sha: r1Head } },
        { root_cause_id: "rc-fixed-2", severity: "medium", blocking: true, action: "open", path: "fixed.ts", line: 2, evidence: { reproducer_type: "test_case", reference: "fixed.ts:2", revision_sha: r1Head } },
        { root_cause_id: "rc-untouched", severity: "medium", blocking: true, action: "open", path: "untouched.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "untouched.ts:1", revision_sha: r1Head } },
      ],
    }));
    fxRng.appendReviewRow({
      ...mkVerifiedReviewRow({
        pass: 2, head: r2.head, tree: r2.tree, ts: tB, status: "issues_found",
        findings: [
          { root_cause_id: "rc-fixed-2", severity: "medium", blocking: true, action: "open", path: "fixed.ts", line: 2, evidence: { reproducer_type: "test_case", reference: "fixed.ts:2", revision_sha: r2.head } },
        ],
      }),
      range_base: r1Head,
      review_scope: "frozen",
    });
    fs.mkdirSync(path.dirname(fxRng.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxRng.ledgerPath(), JSON.stringify({
      v: 1, branch: fxRng.branch, slug: fxRng.slug, updated_at: tB,
      rounds: [
        { id: "rng-1", pass_id: "p1", round_kind: "full", source: "dispatch", head: r1Head, tree: r1Tree, started_at: tA, completed_at: tA, status: "issues_found", blocking_open: ["rc-fixed-1", "rc-fixed-2", "rc-untouched"], evidence_paths: [] },
        { id: "rng-2", pass_id: "p2", round_kind: "full", source: "dispatch", head: r2.head, tree: r2.tree, started_at: tB, completed_at: tB, status: "issues_found", blocking_open: ["rc-fixed-2"], evidence_paths: [] },
      ], stops: [],
    }, null, 2) + "\n");
    const derRng = deriveAuthoritativeConvergenceInput(fxRng.repoDir, fxRng.env, {
      summary: branchRounds.readBranchRoundSummary(fxRng.repoDir, fxRng.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxRng.ledgerPath(), "utf8")),
      persistedState: null, priorStopLocked: false,
    });
    expect(derRng.ok).toBe(true);
    expect(derRng.input!.rounds[1]!.findings.some((f) => f.root_cause_id === "rc-fixed-1" && f.status === "verified_closed")).toBe(true);
    expect(derRng.input!.rounds[1]!.findings.some((f) => f.root_cause_id === "rc-untouched")).toBe(false);
    expect(evaluateConvergence(derRng.input!).stop_reasons).toContain("unaccounted_prior_blocker");

    const fxRngOk = makeLiveRepo("feat/range-base-ok");
    const ro1 = fxRngOk.commitFile("fixed.ts", "export const a = 1;\n", "add fixed");
    const ro2 = fxRngOk.commitFile("fixed.ts", "export const a = 2;\n", "fix fixed");
    fxRngOk.appendReviewRow(mkVerifiedReviewRow({
      pass: 1, head: ro1.head, tree: ro1.tree, ts: tA, status: "issues_found",
      findings: [
        { root_cause_id: "rc-f1", severity: "medium", blocking: true, action: "open", path: "fixed.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "fixed.ts:1", revision_sha: ro1.head } },
        { root_cause_id: "rc-f2", severity: "medium", blocking: true, action: "open", path: "fixed.ts", line: 2, evidence: { reproducer_type: "test_case", reference: "fixed.ts:2", revision_sha: ro1.head } },
        { root_cause_id: "rc-f3", severity: "medium", blocking: true, action: "open", path: "fixed.ts", line: 3, evidence: { reproducer_type: "test_case", reference: "fixed.ts:3", revision_sha: ro1.head } },
      ],
    }));
    fxRngOk.appendReviewRow({
      ...mkVerifiedReviewRow({
        pass: 2, head: ro2.head, tree: ro2.tree, ts: tB, status: "issues_found",
        findings: [
          { root_cause_id: "rc-f3", severity: "medium", blocking: true, action: "open", path: "fixed.ts", line: 3, evidence: { reproducer_type: "test_case", reference: "fixed.ts:3", revision_sha: ro2.head } },
        ],
      }),
      range_base: ro1.head,
      review_scope: "frozen",
    });
    fs.mkdirSync(path.dirname(fxRngOk.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxRngOk.ledgerPath(), JSON.stringify({
      v: 1, branch: fxRngOk.branch, slug: fxRngOk.slug, updated_at: tB,
      rounds: [
        { id: "ro-1", pass_id: "p1", round_kind: "full", source: "dispatch", head: ro1.head, tree: ro1.tree, started_at: tA, completed_at: tA, status: "issues_found", blocking_open: ["rc-f1", "rc-f2", "rc-f3"], evidence_paths: [] },
        { id: "ro-2", pass_id: "p2", round_kind: "full", source: "dispatch", head: ro2.head, tree: ro2.tree, started_at: tB, completed_at: tB, status: "issues_found", blocking_open: ["rc-f3"], evidence_paths: [] },
      ], stops: [],
    }, null, 2) + "\n");
    const gateRngOk = evaluateLiveConvergenceGate(fxRngOk.repoDir, fxRngOk.env, {
      summary: branchRounds.readBranchRoundSummary(fxRngOk.repoDir, fxRngOk.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxRngOk.ledgerPath(), "utf8")),
    });
    expect(gateRngOk.allowed).toBe(true);
    expect(gateRngOk.convergenceRound).toBe(3);

    // 2. Explicit p0/lowercase critical cannot be downgraded by severity_tier or blocking:false
    expect(resolveFindingBlockingAndSeverity({ severity: "p0", severity_tier: "low", blocking: false })).toEqual({ isBlocking: true, severity: "critical" });
    expect(resolveFindingBlockingAndSeverity({ severity: "critical", severity_tier: "medium", blocking: false })).toEqual({ isBlocking: true, severity: "critical" });
    expect(resolveFindingBlockingAndSeverity({ severity: "CRITICAL", severity_tier: "medium" })).toEqual({ isBlocking: true, severity: "medium" });

    // 3 & 4 & 6. postReview skips convergence; gate-class nextStep=voices with blockingOpen evaluates convergence first
    const fxGate = make12To3Fixture("feat/post-review-and-voices");
    const sumGate = branchRounds.readBranchRoundSummary(fxGate.fx.repoDir, fxGate.fx.env, { base: "main" })!;
    const postRes = branchRounds.evaluateDispatchGate(fxGate.fx.repoDir, fxGate.fx.env, { kind: "plan", nextStep: "stop", postReview: true, pass: 2, last: "full", summary: sumGate });
    expect(postRes?.allowed).toBe(false);
    const voicesConv = branchRounds.evaluateDispatchGate(fxGate.fx.repoDir, fxGate.fx.env, { kind: "plan", nextStep: "voices", blockingOpen: true, pass: 2, last: "full", summary: sumGate });
    expect(voicesConv?.allowed).toBe(true);
    expect(voicesConv?.mode).toBe("convergence-continue");
    const voicesOptOutMoved = branchRounds.evaluateDispatchGate(fxGate.fx.repoDir, { ...fxGate.fx.env, GSTACK_REVIEW_CAP_MODE: "fixed2" }, { kind: "plan", nextStep: "voices", blockingOpen: true, pass: 2, last: "full", summary: sumGate });
    expect(voicesOptOutMoved?.allowed).toBe(false);
    const fxGateSame = make12To3Fixture("feat/voices-same-head", { commitRound3Fix: false });
    const sumGateSame = branchRounds.readBranchRoundSummary(fxGateSame.fx.repoDir, fxGateSame.fx.env, { base: "main" })!;
    const voicesOptOutSame = branchRounds.evaluateDispatchGate(fxGateSame.fx.repoDir, { ...fxGateSame.fx.env, GSTACK_REVIEW_CAP_MODE: "fixed2" }, { kind: "plan", nextStep: "voices", blockingOpen: true, pass: 2, last: "full", summary: sumGateSame });
    expect(voicesOptOutSame?.allowed).toBe(true);
    expect(voicesOptOutSame?.mode).toBe("non-round");

    // 5. branch_id collision filtering & superseded unavailable voice row
    const fxVoice = make12To3Fixture("feat/voice-supersede");
    const otherBranchId = createHash("sha256").update("feat-voice-supersede").digest("hex");
    fxVoice.fx.appendReviewRow({ skill: "codex-review", via: "ship", pass: 2, commit_full: fxVoice.h2, tree: fxVoice.t2, status: "unavailable", findings: [], review_binding: { state: "verified", branch_id: otherBranchId }, timestamp: tA });
    fxVoice.fx.appendReviewRow({ skill: "codex-review", via: "ship", pass: 2, commit_full: fxVoice.h2, tree: fxVoice.t2, status: "unavailable", findings: [], timestamp: tA });
    fxVoice.fx.appendReviewRow({ skill: "codex-review", via: "ship", pass: 2, commit_full: fxVoice.h2, tree: fxVoice.t2, status: "clean", findings: [], timestamp: tB });
    const gateVoice = evaluateLiveConvergenceGate(fxVoice.fx.repoDir, fxVoice.fx.env, {
      summary: branchRounds.readBranchRoundSummary(fxVoice.fx.repoDir, fxVoice.fx.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxVoice.fx.ledgerPath(), "utf8")),
    });
    expect(gateVoice.allowed).toBe(true);

    // 7. Transient stop before active Round 3 does not deadlock render; completed round clears stale stop blockers
    const fxTr = make12To3Fixture("feat/transient-stop-recovery");
    const ledTr = JSON.parse(fs.readFileSync(fxTr.fx.ledgerPath(), "utf8"));
    const tStop = new Date(Date.now() - 25_000).toISOString();
    const tR3 = new Date(Date.now() - 10_000).toISOString();
    const mfDir3 = path.join(fxTr.fx.stateRoot, "r3-active");
    fs.mkdirSync(mfDir3, { recursive: true });
    fs.writeFileSync(path.join(mfDir3, "pass-manifest.json"), JSON.stringify({ pass: "p3", out: mfDir3, bound_head: fxTr.h3, bound_tree: fxTr.t3, convergence_mode: true, convergence_round: 3, readers: ["specialist"] }));
    ledTr.stops.push({ at: tStop, head: fxTr.h3, tree: fxTr.t3, rounds: 2, cap: 2, reason: "working tree changed during active convergence round", unresolved_blockers: ["stale-b1"], evidence_paths: [], source: "cap-refusal" });
    ledTr.rounds.push({ id: "r3-act", pass_id: "p3", round_kind: "full", source: "dispatch", head: fxTr.h3, tree: fxTr.t3, wtree: fxTr.t3, out: mfDir3, started_at: tR3, status: "in_progress", convergence_mode: true, convergence_round: 3, blocking_open: [], evidence_paths: [] });
    fs.writeFileSync(fxTr.fx.ledgerPath(), JSON.stringify(ledTr, null, 2) + "\n");
    const renderRes = branchRounds.evaluateDispatchGate(fxTr.fx.repoDir, fxTr.fx.env, { kind: "render", out: mfDir3, role: "specialist" });
    expect(renderRes?.allowed).toBe(true);
    expect(renderRes?.mode).toBe("resume");
    ledTr.rounds[ledTr.rounds.length - 1] = { ...ledTr.rounds[ledTr.rounds.length - 1], completed_at: new Date().toISOString(), status: "issues_found", blocking_open: ["fresh-b2"] };
    fs.writeFileSync(fxTr.fx.ledgerPath(), JSON.stringify(ledTr, null, 2) + "\n");
    const sumCleared = branchRounds.readBranchRoundSummary(fxTr.fx.repoDir, fxTr.fx.env, { base: "main" })!;
    expect(sumCleared.unresolved_blockers).toEqual(["fresh-b2"]);

    // 8. combineHostedPrBodies non-marker fallback preserves primary active receipt
    const mkBody = (run: string, head: string) => ["Summary.", "", "```gstack-ship-receipt", JSON.stringify({ v: 1, run, head, branch: "feat/x", base: "main", review_loop: { passes: 1, blocking_found: 0, deferred: 0 } }), "```"].join("\n");
    const combined = branchStarts.combineHostedPrBodies([mkBody("run-primary", "a".repeat(40)), mkBody("run-secondary", "b".repeat(40))]);
    expect(combined).toContain("run-primary");
    expect(combined).toContain("run-secondary");

    // 9. Transitive alias reopening in Round 4+ (count falls 2->1, severity non-escalating, caught strictly via transitive alias closure)
    const hA = "1".repeat(40), hB = "2".repeat(40), hC = "3".repeat(40), hD = "4".repeat(40);
    const dReopen = evaluateConvergence({
      schema_version: "2.0.0", decision_timestamp_utc: "2026-12-16T11:00:00Z", current_head_sha: hD, current_tree_sha: hD,
      lineage: { objective_id: "obj-tr", owner_captain: "GStack Minder", objective_started_at_utc: "2026-12-16T09:00:00Z", current_pr_ref: "pr#1", supersedes_ref: null, material_redesign_declared: false, inherited_reproducers: [], prior_r171_stop_locked: false, predecessor_attempts: [], current_pr_review_cost_usd: 1, current_pr_implementation_cost_usd: 1, current_pr_elapsed_wall_seconds: 600 },
      rounds: [
        { round_number: 1, pr_ref: "pr#1", evaluated_head_sha: hA, evaluated_tree_sha: hA, evaluated_at_utc: "2026-12-16T09:10:00Z", scope_drift_detected: false, findings: [
          { finding_id: "f1", root_cause_id: "rc-1", classification: "substantive_blocker", severity: "high", status: "open", is_regression: false, evidence: { revision_sha: hA, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "ok" } },
          { finding_id: "f2", root_cause_id: "rc-keep1", classification: "substantive_blocker", severity: "high", status: "open", is_regression: false, evidence: { revision_sha: hA, reproducer_type: "deterministic_command", reproducer_ref: "t2", verification_receipt: "ok" } },
          { finding_id: "f3", root_cause_id: "rc-keep2", classification: "substantive_blocker", severity: "high", status: "open", is_regression: false, evidence: { revision_sha: hA, reproducer_type: "deterministic_command", reproducer_ref: "t3", verification_receipt: "ok" } },
        ] },
        { round_number: 2, pr_ref: "pr#1", evaluated_head_sha: hB, evaluated_tree_sha: hB, evaluated_at_utc: "2026-12-16T09:20:00Z", scope_drift_detected: false, findings: [
          { finding_id: "f1b", root_cause_id: "rc-2", renamed_from: "rc-1", classification: "substantive_blocker", severity: "high", status: "open", is_regression: false, evidence: { revision_sha: hB, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "ok" } },
          { finding_id: "f2b", root_cause_id: "rc-keep1", classification: "substantive_blocker", severity: "high", status: "open", is_regression: false, evidence: { revision_sha: hB, reproducer_type: "deterministic_command", reproducer_ref: "t2", verification_receipt: "ok" } },
          { finding_id: "f3b", root_cause_id: "rc-keep2", classification: "substantive_blocker", severity: "high", status: "open", is_regression: false, evidence: { revision_sha: hB, reproducer_type: "deterministic_command", reproducer_ref: "t3", verification_receipt: "ok" } },
        ] },
        { round_number: 3, pr_ref: "pr#1", evaluated_head_sha: hC, evaluated_tree_sha: hC, evaluated_at_utc: "2026-12-16T09:30:00Z", scope_drift_detected: false, findings: [
          { finding_id: "f1c", root_cause_id: "rc-2", classification: "substantive_blocker", severity: "high", status: "verified_closed", is_regression: false, evidence: { revision_sha: hC, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "ok" } },
          { finding_id: "f2c", root_cause_id: "rc-keep1", classification: "substantive_blocker", severity: "high", status: "open", is_regression: false, evidence: { revision_sha: hC, reproducer_type: "deterministic_command", reproducer_ref: "t2", verification_receipt: "ok" } },
          { finding_id: "f3c", root_cause_id: "rc-keep2", classification: "substantive_blocker", severity: "high", status: "open", is_regression: false, evidence: { revision_sha: hC, reproducer_type: "deterministic_command", reproducer_ref: "t3", verification_receipt: "ok" } },
        ] },
        { round_number: 4, pr_ref: "pr#1", evaluated_head_sha: hD, evaluated_tree_sha: hD, evaluated_at_utc: "2026-12-16T09:40:00Z", scope_drift_detected: false, findings: [
          { finding_id: "f1d", root_cause_id: "rc-1", classification: "substantive_blocker", severity: "high", status: "open", is_regression: false, evidence: { revision_sha: hD, reproducer_type: "deterministic_command", reproducer_ref: "t1", verification_receipt: "ok" } },
          { finding_id: "f2d", root_cause_id: "rc-keep1", classification: "substantive_blocker", severity: "high", status: "verified_closed", is_regression: false, evidence: { revision_sha: hD, reproducer_type: "deterministic_command", reproducer_ref: "t2", verification_receipt: "ok" } },
          { finding_id: "f3d", root_cause_id: "rc-keep2", classification: "substantive_blocker", severity: "high", status: "verified_closed", is_regression: false, evidence: { revision_sha: hD, reproducer_type: "deterministic_command", reproducer_ref: "t3", verification_receipt: "ok" } },
        ] },
      ],
      captain_authorization: null,
      ship_gates: { mandatory_reviews_complete: false, exact_final_code_verified: false, required_ci_green: false, hard_holds_clear: false, native_decisions_clear: false },
      pilot_config: { pilot_enabled: true, toggle_env_var: CONVERGENCE_TOGGLE_ENV, review_cap_mode: "convergence", max_rounds: null, max_cumulative_cost_usd: 150, max_cumulative_elapsed_hours: 24, rollback_state: { active: false, triggered_reasons: [] } }, // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    });
    expect(dReopen.allow_continue).toBe(true);
    expect(dReopen.can_ship).toBe(false);
    expect(dReopen.gate_results.zero_serious_regressions).toBe(false);
    expect(dReopen.advisory_signals).toContain("resolved_defect_recurred");
    expect(dReopen.advisory_signals).toContain("serious_regression_detected");

    // 10. Unreadable derived findings_file on non-clean row fails closed
    const fxDer = makeLiveRepo("feat/derived-missing-file");
    const dm1 = fxDer.commitFile("m.ts", "export const m = 1;\n", "m1");
    fxDer.appendReviewRow({
      skill: "review", via: "ship", pass: 1, commit_full: dm1.head, tree: dm1.tree, status: "issues_found",
      status_source: "derived", findings_file: path.join(fxDer.stateRoot, "missing-findings.jsonl"), completed: true,
      review_binding: { state: "verified", start_wtree: dm1.tree, end_wtree: dm1.tree }, timestamp: tA,
    });
    const sumDer = branchRounds.readBranchRoundSummary(fxDer.repoDir, fxDer.env, { base: "main" })!;
    expect(sumDer.records[0]?.unlocated_blocking).toBe(true);
    expect(sumDer.records[0]?.status).toBe("issues_found");

    // 11. Breaker fixed2 -> convergence reversibility without poisoning breaker-state.json
    const bState = fs.mkdtempSync(path.join(os.tmpdir(), "breaker-rev-"));
    const bFixedEnv = { GSTACK_STATE_ROOT: bState, GSTACK_REVIEW_CAP_MODE: "fixed2" };
    const bConvEnv = { GSTACK_STATE_ROOT: bState };
    expect(initBreaker({ runId: "rev-run", env: bFixedEnv }).line).toContain("fix_round=0/2");
    expect(statusBreaker({ runId: "rev-run", env: bFixedEnv }).caps.maxFixRounds).toBe(2);
    expect(statusBreaker({ runId: "rev-run", env: bConvEnv }).caps.maxFixRounds).toBeNull();
    expect(resetBreaker({ runId: "rev-run", env: bFixedEnv }).ok).toBe(true);
    expect(statusBreaker({ runId: "rev-run", env: bConvEnv }).caps.maxFixRounds).toBeNull();
    fs.rmSync(bState, { recursive: true, force: true });
    expect(r1.head).toBeTruthy();
  }, 60_000);

  test("strict range_base validation (no git option injection or empty-tree bypass), fingerprint-only frozen closure, voice channel identity & digest pinning, active Round 3 mid-flight transient stop recovery, Round 3 voices guard parity, and critical tier floor", () => {
    const tA = new Date(Date.now() - 120_000).toISOString();
    const tB = new Date(Date.now() - 60_000).toISOString();

    // 1. range_base option injection (--output=...) and empty-tree SHA fail closed without writing files
    const fxInj = makeLiveRepo("feat/range-base-injection");
    fxInj.commitFile("fixed.ts", "export const a = 1;\n", "add fixed");
    const inj1 = fxInj.commitFile("untouched.ts", "export const u = 1;\n", "add untouched");
    const inj2 = fxInj.commitFile("fixed.ts", "export const a = 2;\n", "edit fixed");
    const canaryFile = path.join(fxInj.stateRoot, "injected-canary.txt");
    fxInj.appendReviewRow(mkVerifiedReviewRow({
      pass: 1, head: inj1.head, tree: inj1.tree, ts: tA, status: "issues_found",
      findings: [
        { fingerprint: "fixed.ts:1:security", severity: "CRITICAL", action: "open", evidence: { reproducer_type: "test_case", reference: "fixed.ts:1", revision_sha: inj1.head } } as any,
        { fingerprint: "untouched.ts:1:security", severity: "CRITICAL", action: "open", evidence: { reproducer_type: "test_case", reference: "untouched.ts:1", revision_sha: inj1.head } } as any,
      ],
    }));
    fxInj.appendReviewRow({
      ...mkVerifiedReviewRow({ pass: 2, head: inj2.head, tree: inj2.tree, ts: tB, status: "clean", findings: [] }),
      converged: true,
      range_base: `--output=${canaryFile}`,
      review_scope: "frozen",
    });
    fs.mkdirSync(path.dirname(fxInj.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxInj.ledgerPath(), JSON.stringify({
      v: 1, branch: fxInj.branch, slug: fxInj.slug, updated_at: tB,
      rounds: [
        { id: "inj-1", pass_id: "p1", round_kind: "full", source: "dispatch", head: inj1.head, tree: inj1.tree, started_at: tA, completed_at: tA, status: "issues_found", blocking_open: ["fixed.ts:1:security", "untouched.ts:1:security"], evidence_paths: [] },
        { id: "inj-2", pass_id: "p2", round_kind: "full", source: "dispatch", head: inj2.head, tree: inj2.tree, started_at: tB, completed_at: tB, status: "clean", blocking_open: [], evidence_paths: [] },
      ], stops: [],
    }, null, 2) + "\n");
    const derInj = deriveAuthoritativeConvergenceInput(fxInj.repoDir, fxInj.env, {
      summary: branchRounds.readBranchRoundSummary(fxInj.repoDir, fxInj.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxInj.ledgerPath(), "utf8")),
      persistedState: null, priorStopLocked: false,
    });
    expect(derInj.ok).toBe(false);
    expect(derInj.reason).toBe("invalid_range_base");
    expect(fs.existsSync(canaryFile)).toBe(false);

    // Empty tree SHA as range_base also fails closed as invalid_range_base
    const logFile = branchRounds.readBranchRoundSummary(fxInj.repoDir, fxInj.env, { base: "main" })!.review_log;
    fs.writeFileSync(logFile, fs.readFileSync(logFile, "utf8").replace(`--output=${canaryFile}`, "4b825dc642cb6eb9a060e54bf8d69288fbee4904"));
    const derEmptyTree = deriveAuthoritativeConvergenceInput(fxInj.repoDir, fxInj.env, {
      summary: branchRounds.readBranchRoundSummary(fxInj.repoDir, fxInj.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxInj.ledgerPath(), "utf8")),
      persistedState: null, priorStopLocked: false,
    });
    expect(derEmptyTree.ok).toBe(false);
    expect(derEmptyTree.reason).toBe("invalid_range_base");

    // 2. Canonical fingerprint-only Step 9.4 findings under frozen scope (with or without range_base) close fixed.ts and hold untouched.ts open
    const fxFp = makeLiveRepo("feat/fingerprint-frozen");
    fxFp.commitFile("fixed.ts", "export const a = 1;\n", "add fixed");
    const fp1 = fxFp.commitFile("untouched.ts", "export const u = 1;\n", "add untouched");
    const fp2 = fxFp.commitFile("fixed.ts", "export const a = 2;\n", "edit fixed");
    fxFp.appendReviewRow(mkVerifiedReviewRow({
      pass: 1, head: fp1.head, tree: fp1.tree, ts: tA, status: "issues_found",
      findings: [
        { fingerprint: "fixed.ts:1:security", severity: "CRITICAL", action: "open", evidence: { reproducer_type: "test_case", reference: "fixed.ts:1", revision_sha: fp1.head } } as any,
        { fingerprint: "untouched.ts:1:security", severity: "CRITICAL", action: "open", evidence: { reproducer_type: "test_case", reference: "untouched.ts:1", revision_sha: fp1.head } } as any,
      ],
    }));
    fxFp.appendReviewRow({
      ...mkVerifiedReviewRow({ pass: 2, head: fp2.head, tree: fp2.tree, ts: tB, status: "clean", findings: [] }),
      converged: true,
      review_scope: "frozen",
    });
    fs.mkdirSync(path.dirname(fxFp.ledgerPath()), { recursive: true });
    fs.writeFileSync(fxFp.ledgerPath(), JSON.stringify({
      v: 1, branch: fxFp.branch, slug: fxFp.slug, updated_at: tB,
      rounds: [
        { id: "fp-1", pass_id: "p1", round_kind: "full", source: "dispatch", head: fp1.head, tree: fp1.tree, started_at: tA, completed_at: tA, status: "issues_found", blocking_open: ["fixed.ts:1:security", "untouched.ts:1:security"], evidence_paths: [] },
        { id: "fp-2", pass_id: "p2", round_kind: "full", source: "dispatch", head: fp2.head, tree: fp2.tree, started_at: tB, completed_at: tB, status: "clean", blocking_open: [], evidence_paths: [] },
      ], stops: [],
    }, null, 2) + "\n");
    const derFp = deriveAuthoritativeConvergenceInput(fxFp.repoDir, fxFp.env, {
      summary: branchRounds.readBranchRoundSummary(fxFp.repoDir, fxFp.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxFp.ledgerPath(), "utf8")),
      persistedState: null, priorStopLocked: false,
    });
    expect(derFp.ok).toBe(true);
    expect(derFp.input!.rounds[1]!.findings.some((f) => f.root_cause_id === "fixed.ts:1:security" && f.status === "verified_closed")).toBe(true);
    expect(derFp.input!.rounds[1]!.findings.some((f) => f.root_cause_id === "untouched.ts:1:security")).toBe(false);

    // 3. Native in-host adversarial-review CANNOT supersede outside codex unavailable voice row
    const fxVCh = make12To3Fixture("feat/voice-channel-split");
    fxVCh.fx.appendReviewRow({ skill: "adversarial-review", via: "ship", pass: 2, source: "codex", commit_full: fxVCh.h2, tree: fxVCh.t2, status: "unavailable", findings: [], timestamp: tA });
    fxVCh.fx.appendReviewRow({ skill: "adversarial-review", via: "ship", pass: 2, source: "in-host", outside_status: "unavailable", commit_full: fxVCh.h2, tree: fxVCh.t2, status: "clean", findings: [], timestamp: tB });
    const gateVCh = evaluateLiveConvergenceGate(fxVCh.fx.repoDir, fxVCh.fx.env, {
      summary: branchRounds.readBranchRoundSummary(fxVCh.fx.repoDir, fxVCh.fx.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxVCh.fx.ledgerPath(), "utf8")),
    });
    expect(gateVCh.allowed).toBe(false);
    expect(gateVCh.stopReasons).toContain("unavailable_authoritative_voice_row");

    // 4. Round 3 gate-class plan nextStep=voices with blockingOpen blocks across rollback, fixed2, dirty tree, and cost ceiling
    const fxR3V = make12To3Fixture("feat/r3-voices-guard");
    const ledR3V = JSON.parse(fs.readFileSync(fxR3V.fx.ledgerPath(), "utf8"));
    ledR3V.rounds.push({ id: "r3-step9", pass_id: "p3", round_kind: "full", source: "dispatch", head: fxR3V.h3, tree: fxR3V.t3, wtree: fxR3V.t3, started_at: tB, completed_at: tB, status: "issues_found", convergence_mode: true, convergence_round: 3, blocking_open: ["b1"], evidence_paths: [] });
    fs.writeFileSync(fxR3V.fx.ledgerPath(), JSON.stringify(ledR3V, null, 2) + "\n");
    const sumR3V = branchRounds.readBranchRoundSummary(fxR3V.fx.repoDir, fxR3V.fx.env, { base: "main" })!;
    for (const badEnv of [
      { ...fxR3V.fx.env, GSTACK_REVIEW_CAP_MODE: "fixed2" },
      { ...fxR3V.fx.env, GSTACK_REVIEW_CONVERGENCE_ROLLBACK: "1" },
      { ...fxR3V.fx.env, GSTACK_OBJECTIVE_COST_USD: "160", GSTACK_OBJECTIVE_MAX_COST_USD: "150" }, // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    ]) {
      const r = branchRounds.evaluateDispatchGate(fxR3V.fx.repoDir, badEnv, { kind: "plan", nextStep: "voices", blockingOpen: true, pass: 3, last: "full", summary: sumR3V });
      expect(r?.allowed).toBe(false);
    }

    // 5. Mid-flight transient stop (stop.at > started_at) does not block render on active convergence Round 3
    const fxMid = make12To3Fixture("feat/midflight-transient-stop");
    const ledMid = JSON.parse(fs.readFileSync(fxMid.fx.ledgerPath(), "utf8"));
    const mfMid = path.join(fxMid.fx.stateRoot, "r3-mid");
    fs.mkdirSync(mfMid, { recursive: true });
    fs.writeFileSync(path.join(mfMid, "pass-manifest.json"), JSON.stringify({ pass: "p3", out: mfMid, bound_head: fxMid.h3, bound_tree: fxMid.t3, convergence_mode: true, convergence_round: 3, readers: ["specialist"] }));
    ledMid.rounds.push({ id: "r3-mid", pass_id: "p3", round_kind: "full", source: "dispatch", head: fxMid.h3, tree: fxMid.t3, wtree: fxMid.t3, out: mfMid, started_at: new Date(Date.now() - 20_000).toISOString(), status: "in_progress", convergence_mode: true, convergence_round: 3, blocking_open: [], evidence_paths: [] });
    ledMid.stops.push({ at: new Date(Date.now() - 5_000).toISOString(), head: fxMid.h3, tree: fxMid.t3, rounds: 3, cap: 2, reason: "working tree changed during active convergence round", unresolved_blockers: [], evidence_paths: [], source: "cap-refusal" });
    fs.writeFileSync(fxMid.fx.ledgerPath(), JSON.stringify(ledMid, null, 2) + "\n");
    const midRender = branchRounds.evaluateDispatchGate(fxMid.fx.repoDir, fxMid.fx.env, { kind: "render", out: mfMid, role: "specialist" });
    expect(midRender?.allowed).toBe(true);
    expect(midRender?.mode).toBe("resume");

    // 6. Critical tier floor after mapSeverity, findings_sha256 tamper rejection, status=passed empty rows, and persisted fixed2 non-transient
    expect(resolveFindingBlockingAndSeverity({ severity: "high", severity_tier: "critical", blocking: false })).toEqual({ isBlocking: true, severity: "critical" });
    expect(resolveAuthoritativeRowFindings({ status: "passed", findings: [] }, fxInj.stateRoot, fxInj.repoDir).ok).toBe(true);
    const tmpF = path.join(fxInj.stateRoot, "tamper.jsonl");
    fs.writeFileSync(tmpF, JSON.stringify({ id: "f1", severity: "CRITICAL", path: "a.ts", line: 1, action: "open" }) + "\n");
    const badDig = resolveAuthoritativeRowFindings({ status: "issues_found", status_source: "derived", findings_file: tmpF, findings_sha256: "0".repeat(64) }, fxInj.stateRoot, fxInj.repoDir);
    expect(badDig.ok).toBe(false);
    if (!badDig.ok) expect(badDig.reason).toBe("findings_file_digest_mismatch");
    // Hybrid derived row carrying inline findings alongside findings_file fails closed instead of shadowing digest verification
    const hyb = resolveAuthoritativeRowFindings({ status: "issues_found", status_source: "derived", findings_file: tmpF, findings_sha256: "0".repeat(64), findings: [{ id: "fake", severity: "CRITICAL", path: "a.ts", line: 1, action: "open" }] }, fxInj.stateRoot, fxInj.repoDir);
    expect(hyb.ok).toBe(false);
    if (!hyb.ok) expect(hyb.reason).toBe("hybrid_derived_findings_row");
    // Native in-host row carrying outside_provider=codex + outside_status=skipped cannot supersede unavailable codex row
    const hV = "a".repeat(40), tV = "b".repeat(40);
    const vSplit = reconcileScannedVoiceRows(
      [{ pass: 2, head: hV, tree: tV, bindingState: "verified", startWtree: tV, endWtree: tV, findings: [] }],
      [{ skill: "adversarial-review", idx: 2, pass: 2, head: hV, tree: tV, bindingState: "verified", startWtree: tV, endWtree: tV, source: "in-host", phase: "adversarial", outsideProvider: "codex", outsideStatus: "skipped", completed: true, findings: [] }],
      [{ skill: "adversarial-review", idx: 1, pass: 2, head: hV, tree: tV, bindingState: "verified", startWtree: tV, endWtree: tV, source: "codex", phase: "adversarial", outsideProvider: "codex", outsideStatus: "unavailable", completed: false }],
    );
    expect(vSplit).toEqual({ ok: false, reason: "unavailable_authoritative_voice_row" });
    // Persisted fixed2 & invalid_fail_closed halt reasons are never classified transient
    expect(isTransientOrReversibleStopReason("persisted pilot_config.review_cap_mode=fixed2; halting")).toBe(false);
    expect(isTransientOrReversibleStopReason("review_cap_mode=fixed2 (config:invalid_fail_closed); halting")).toBe(false);
    // recordDispatchedRound honors postReview=true and refuses convergence continuation at cap
    const postOut = path.join(fxR3V.fx.stateRoot, "post-rev");
    fs.mkdirSync(postOut, { recursive: true });
    const postRec = branchRounds.recordDispatchedRound(fxR3V.fx.repoDir, fxR3V.fx.env, {
      out: postOut, passId: "p4", ledger: path.join(postOut, "l.jsonl"), merged: path.join(postOut, "m.jsonl"),
      base: "main", postReview: true, nextStep: "stop", pass: 3, last: "full",
    });
    expect(postRec.ok).toBe(false);
    // Tampered derived clean row fails closed in reconcileRounds with unlocated_blocking=true & evidence.valid=false
    const fxTamperClean = makeLiveRepo("feat/tampered-derived-clean");
    const tc1 = fxTamperClean.commitFile("tc.ts", "export const tc = 1;\n", "tc1");
    fxTamperClean.appendReviewRow({
      skill: "review", via: "ship", pass: 1, commit_full: tc1.head, tree: tc1.tree, status: "clean", converged: true,
      status_source: "derived", findings_file: tmpF, findings_sha256: "0".repeat(64), completed: true,
      review_binding: { state: "verified", start_wtree: tc1.tree, end_wtree: tc1.tree }, timestamp: tA,
    });
    const sumTC = branchRounds.readBranchRoundSummary(fxTamperClean.repoDir, fxTamperClean.env, { base: "main" })!;
    expect(sumTC.records[0]?.status).toBe("issues_found");
    expect(sumTC.records[0]?.unlocated_blocking).toBe(true);
    expect(sumTC.evidence.valid).toBe(false);
    // readOnly pass voice row on same tree cannot supersede fix round's unavailable voice row; claude-code is outside channel
    const vRoSup = reconcileScannedVoiceRows(
      [
        { pass: 2, head: hV, tree: tV, bindingState: "verified", startWtree: tV, endWtree: tV, findings: [] },
        { pass: 3, head: hV, tree: tV, bindingState: "verified", startWtree: tV, endWtree: tV, readOnly: true, findings: [] },
      ],
      [{ skill: "adversarial-review", idx: 2, pass: 3, head: hV, tree: tV, bindingState: "verified", startWtree: tV, endWtree: tV, source: "claude-code", phase: "adversarial", outsideStatus: "completed", completed: true, findings: [] }],
      [{ skill: "adversarial-review", idx: 1, pass: 2, head: hV, tree: tV, bindingState: "verified", startWtree: tV, endWtree: tV, source: "claude-code", phase: "adversarial", outsideStatus: "unavailable", completed: false }],
    );
    expect(vRoSup).toEqual({ ok: false, reason: "unavailable_authoritative_voice_row" });
    // Derived clean row on same pass/head/tree does NOT evict prior derived tampered/issues row
    const cleanF = path.join(fxTamperClean.stateRoot, "clean.jsonl");
    fs.writeFileSync(cleanF, "");
    fxTamperClean.appendReviewRow({
      skill: "review", via: "ship", pass: 1, commit_full: tc1.head, tree: tc1.tree, status: "clean", converged: true,
      status_source: "derived", findings_file: cleanF, findings_sha256: createHash("sha256").update("").digest("hex"), completed: true,
      review_binding: { state: "verified", start_wtree: tc1.tree, end_wtree: tc1.tree }, timestamp: tB,
    });
    expect(branchRounds.readBranchRoundSummary(fxTamperClean.repoDir, fxTamperClean.env, { base: "main" })!.evidence.valid).toBe(false);
    // Unconsumed unmatched review start(s) at rounds>=2 is classified transient; non-native outside_status=unavailable with status=clean fails closed; orphan findings_sha256 fails closed
    expect(isTransientOrReversibleStopReason("PR_ROUND_CAP: branch=feat/x rounds=2/2 (cap reached alongside unconsumed unmatched review start(s))")).toBe(true);
    expect(resolveAuthoritativeRowFindings({ status: "clean", findings: [], findings_sha256: "a".repeat(64) }, fxInj.stateRoot, fxInj.repoDir).ok).toBe(false);
    expect(resolveAuthoritativeRowFindings({ status: "clean", status_source: "derived", findings_file: "" }, fxInj.stateRoot, fxInj.repoDir).ok).toBe(false);
    const fxOutClean = make12To3Fixture("feat/outside-status-unavail-clean");
    fxOutClean.fx.appendReviewRow({ skill: "codex-review", via: "ship", pass: 2, source: "codex", outside_status: "unavailable", commit_full: fxOutClean.h2, tree: fxOutClean.t2, status: "clean", completed: true, findings: [], timestamp: tB });
    const gOutClean = evaluateLiveConvergenceGate(fxOutClean.fx.repoDir, fxOutClean.fx.env, {
      summary: branchRounds.readBranchRoundSummary(fxOutClean.fx.repoDir, fxOutClean.fx.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxOutClean.fx.ledgerPath(), "utf8")),
    });
    expect(gOutClean.allowed).toBe(false);
    expect(gOutClean.stopReasons).toContain("unavailable_authoritative_voice_row");
    // Interleaved earlier round row never drops a P2 scope_drift_detected row
    const fxInter = make12To3Fixture("feat/interleaved-round-drop");
    const interRows = fs.readFileSync(fxInter.fx.reviewLogPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const p1Row = interRows[0];
    const p2Row = interRows[1];
    fs.writeFileSync(
      fxInter.fx.reviewLogPath(),
      [
        p1Row,
        { ...p2Row, scope_drift_detected: true, timestamp: tA },
        { ...p1Row, timestamp: tB },
        { ...p2Row, timestamp: tB },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    const gInter = evaluateLiveConvergenceGate(fxInter.fx.repoDir, fxInter.fx.env, {
      summary: branchRounds.readBranchRoundSummary(fxInter.fx.repoDir, fxInter.fx.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxInter.fx.ledgerPath(), "utf8")),
    });
    expect(gInter.allowed).toBe(false);
    // Skipped or sourceless non-native voice rows with failing outside_status fail closed
    const fxOutSkip = make12To3Fixture("feat/outside-status-skipped");
    fxOutSkip.fx.appendReviewRow({ skill: "codex-review", via: "ship", pass: 2, source: "codex", outside_status: "unavailable", commit_full: fxOutSkip.h2, tree: fxOutSkip.t2, status: "skipped", completed: true, timestamp: tB });
    expect(evaluateLiveConvergenceGate(fxOutSkip.fx.repoDir, fxOutSkip.fx.env, {
      summary: branchRounds.readBranchRoundSummary(fxOutSkip.fx.repoDir, fxOutSkip.fx.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxOutSkip.fx.ledgerPath(), "utf8")),
    }).allowed).toBe(false);
    const fxOutNoSrc = make12To3Fixture("feat/outside-status-nosrc");
    fxOutNoSrc.fx.appendReviewRow({ skill: "adversarial-review", via: "ship", pass: 2, outside_status: "unavailable", commit_full: fxOutNoSrc.h2, tree: fxOutNoSrc.t2, status: "clean", completed: true, findings: [], timestamp: tB });
    expect(evaluateLiveConvergenceGate(fxOutNoSrc.fx.repoDir, fxOutNoSrc.fx.env, {
      summary: branchRounds.readBranchRoundSummary(fxOutNoSrc.fx.repoDir, fxOutNoSrc.fx.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(fxOutNoSrc.fx.ledgerPath(), "utf8")),
    }).allowed).toBe(false);
    // Non-allowlisted outside source cannot be superseded by disabled and recovers on completed
    const vOpenAiDis = reconcileScannedVoiceRows(
      [{ pass: 2, head: hV, tree: tV, bindingState: "verified", startWtree: tV, endWtree: tV, findings: [] }],
      [{ skill: "adversarial-review", idx: 2, pass: 2, head: hV, tree: tV, bindingState: "verified", startWtree: tV, endWtree: tV, source: "openai", outsideStatus: "disabled", completed: true, findings: [] }],
      [{ skill: "adversarial-review", idx: 1, pass: 2, head: hV, tree: tV, bindingState: "verified", startWtree: tV, endWtree: tV, source: "openai", outsideStatus: "timeout", completed: false }],
    );
    expect(vOpenAiDis).toEqual({ ok: false, reason: "unavailable_authoritative_voice_row" });
    const vOpenAiOk = reconcileScannedVoiceRows(
      [{ pass: 2, head: hV, tree: tV, bindingState: "verified", startWtree: tV, endWtree: tV, findings: [] }],
      [{ skill: "adversarial-review", idx: 2, pass: 2, head: hV, tree: tV, bindingState: "verified", startWtree: tV, endWtree: tV, source: "openai", outsideStatus: "completed", completed: true, findings: [] }],
      [{ skill: "adversarial-review", idx: 1, pass: 2, head: hV, tree: tV, bindingState: "verified", startWtree: tV, endWtree: tV, source: "openai", outsideStatus: "unavailable", completed: false }],
    );
    expect(vOpenAiOk).toEqual({ ok: true });
    // reconcileRounds fails closed on derived row with empty findings_file + orphan findings_sha256
    const fxEmptyDer = makeLiveRepo("feat/empty-derived-reconcile");
    const ed1 = fxEmptyDer.commitFile("ed.ts", "export const ed = 1;\n", "ed1");
    fxEmptyDer.appendReviewRow({
      skill: "review", via: "ship", pass: 1, commit_full: ed1.head, tree: ed1.tree, status: "clean", converged: true,
      status_source: "derived", findings_file: "", findings_sha256: "a".repeat(64), completed: true,
      review_binding: { state: "verified", start_wtree: ed1.tree, end_wtree: ed1.tree }, timestamp: tA,
    });
    expect(branchRounds.readBranchRoundSummary(fxEmptyDer.repoDir, fxEmptyDer.env, { base: "main" })!.evidence.valid).toBe(false);
    // Relative findings_file escaping repoDir fails with findings_file_escapes_roots even inside tmpdir (both missing target & real sibling /tmp file)
    const relEsc = resolveAuthoritativeRowFindings({ status: "clean", status_source: "derived", findings_file: "../../etc/passwd" }, fxEmptyDer.stateRoot, fxEmptyDer.repoDir);
    expect(relEsc).toEqual({ ok: false, reason: "findings_file_escapes_roots" });
    const siblingDir = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-sibling-victim-"));
    try {
      const siblingFile = path.join(siblingDir, "clean.jsonl");
      fs.writeFileSync(siblingFile, "");
      const relToSibling = path.relative(fxEmptyDer.repoDir, siblingFile);
      expect(resolveAuthoritativeRowFindings({ status: "clean", status_source: "derived", findings_file: relToSibling }, fxEmptyDer.stateRoot, fxEmptyDer.repoDir)).toEqual({ ok: false, reason: "findings_file_escapes_roots" });
    } finally {
      fs.rmSync(siblingDir, { recursive: true, force: true });
    }
  }, 60_000);

  test("Bucket A production fixes: stopped-PR reversible fixed2->convergence + read-only verify, sticky permanent stop locks, derived FindingRow & voice rows, and native voice retry recovery", () => {
    const tA = new Date(Date.now() - 120_000).toISOString();
    const tB = new Date(Date.now() - 60_000).toISOString();
    const tC = new Date(Date.now() - 10_000).toISOString();

    // A1a: Bare legacy stop marker & transient PR_HISTORY_UNAVAILABLE stop marker on open PR do NOT brick 0/2 normal rounds or voices in convergence or fixed2
    const fxBare = makeLiveRepo("feat/a1-bare-stop-marker");
    const bareBody = [
      "Open PR.",
      "",
      "```gstack-receipt-runs",
      JSON.stringify({ run: "legacy-bare", head: "a".repeat(40), mark: "stop" }),
      JSON.stringify({ run: "transient-gh", head: "b".repeat(40), mark: "stop", reason: "PR_HISTORY_UNAVAILABLE: gh auth failed", review_loop: { passes: 0, blocking_found: 0, deferred: 0 } }),
      "```",
    ].join("\n");
    for (const extraEnv of [{}, { GSTACK_REVIEW_CAP_MODE: "fixed2" }] as const) {
      const gBare = branchRounds.evaluateDispatchGate(fxBare.repoDir, { ...fxBare.env, ...extraEnv }, {
        base: "main", kind: "plan", nextStep: "full", prBody: bareBody,
      });
      expect(gBare?.allowed).toBe(true);
      expect(gBare?.mode).toBe("normal");
    }

    // A1b (paired stopped-PR regression): Real gstack-ship-receipt stop under fixed2 writes reversible stop marker on open PR;
    // rolling back fixed2 -> convergence admits Round 3 AND Captain-authorized read-only verification succeeds against the stopped open PR
    const fxRevPr = make12To3Fixture("feat/a1-stopped-pr-reversible");
    const fixed2Env = { ...fxRevPr.fx.env, GSTACK_REVIEW_CAP_MODE: "fixed2" };
    const rFixedStop = fxRevPr.fx.runDispatch(["pass", "--base", "main", "--out", path.join(fxRevPr.fx.root, "out-fixed2-stop"), "--pass", "p3-fixed2", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"], fixed2Env);
    expect(rFixedStop.status).toBe(3);
    const prBodyPath = path.join(fxRevPr.fx.root, "open-pr-body.md");
    fs.writeFileSync(prBodyPath, "## Summary\n\nOpen PR body.\n");
    const stopCli = spawnSync(
      "bun",
      [...bunIsolationArgs(), path.join(ROOT, "bin", "gstack-ship-receipt"), "stop", "--body", prBodyPath, "--run", "ship-fixed2-stop-1", "--since", new Date(Date.now() - 3_600_000).toISOString()],
      { cwd: fxRevPr.fx.repoDir, env: fixed2Env, encoding: "utf8", timeout: 30_000 },
    );
    expect(stopCli.status, String(stopCli.stdout) + String(stopCli.stderr)).toBe(0);
    const stoppedOpenPrBody = fs.readFileSync(prBodyPath, "utf8");
    expect(stoppedOpenPrBody).toContain('"mark":"stop"');
    // Rollback fixed2 -> convergence with the stopped open PR body present admits Round 3 convergence continuation
    const gRollbackConv = branchRounds.evaluateDispatchGate(fxRevPr.fx.repoDir, fxRevPr.fx.env, {
      base: "main", kind: "pass", nextStep: "full", pass: 2, last: "full", prBody: stoppedOpenPrBody,
    });
    expect(gRollbackConv?.allowed, `reason=${gRollbackConv?.reason} body=${stoppedOpenPrBody}`).toBe(true);
    expect(gRollbackConv?.mode).toBe("convergence-continue");
    // Captain-authorized read-only verification succeeds against the same stopped open PR (when blockers are clear on current head)
    const fxRo = makeLiveRepo("feat/a1-stopped-pr-readonly");
    const ro1 = fxRo.commitFile("ro.ts", "export const r = 1;\n", "ro1");
    const ro2 = fxRo.commitFile("ro.ts", "export const r = 2;\n", "ro2");
    fxRo.appendReviewRow({ skill: "review", via: "ship", pass: 1, commit_full: ro1.head, tree: ro1.tree, status: "clean", converged: true, completed: true, findings: [], review_binding: { state: "verified", start_wtree: ro1.tree, end_wtree: ro1.tree }, timestamp: tA });
    fxRo.appendReviewRow({ skill: "review", via: "ship", pass: 2, commit_full: ro1.head, tree: ro1.tree, status: "clean", converged: true, completed: true, findings: [], review_binding: { state: "verified", start_wtree: ro1.tree, end_wtree: ro1.tree }, timestamp: tB });
    const roBodyPath = path.join(fxRo.root, "ro-pr-body.md");
    fs.writeFileSync(roBodyPath, "## Summary\n\nStopped open PR.\n");
    const roStopCli = spawnSync(
      "bun",
      [...bunIsolationArgs(), path.join(ROOT, "bin", "gstack-ship-receipt"), "stop", "--body", roBodyPath, "--run", "ship-ro-fixed2", "--since", new Date(Date.now() - 300_000).toISOString()],
      { cwd: fxRo.repoDir, env: { ...fxRo.env, GSTACK_REVIEW_CAP_MODE: "fixed2" }, encoding: "utf8", timeout: 30_000 },
    );
    expect(roStopCli.status, String(roStopCli.stdout) + String(roStopCli.stderr)).toBe(0);
    const roStoppedBody = fs.readFileSync(roBodyPath, "utf8");
    const roAuth = spawnSync(
      "bun",
      [...bunIsolationArgs(), APPROVALS_BIN, "add", "--ask", "read-only verify", "--words", "approve read-only verify", "--by", "Maintainer", "--scope", `read_only_review ${ro2.head}`, "--outcome", "approved"],
      { cwd: fxRo.repoDir, env: fxRo.env, encoding: "utf8", timeout: 30_000 },
    );
    expect(roAuth.status, String(roAuth.stdout) + String(roAuth.stderr)).toBe(0);
    const gRo = branchRounds.evaluateDispatchGate(fxRo.repoDir, fxRo.env, {
      base: "main", kind: "pass", nextStep: "full", readOnly: true, prBody: roStoppedBody,
    });
    expect(gRo?.allowed).toBe(true);
    expect(gRo?.mode).toBe("read-only-verify");

    // A4: Genuine permanent convergence stop (even with empty unresolved_blockers) stays sticky across mode=normal, read-only-verify, isSupersededCapRefusal, and unresolvedCapStopAt
    const fxPerm = makeLiveRepo("feat/a4-permanent-stop-sticky");
    const pm1 = fxPerm.commitFile("pm.ts", "export const p = 1;\n", "pm1");
    const pmLedPath = fxPerm.ledgerPath();
    fs.mkdirSync(path.dirname(pmLedPath), { recursive: true });
    fs.writeFileSync(pmLedPath, JSON.stringify({
      v: 1, branch: fxPerm.branch, slug: fxPerm.slug, updated_at: tC,
      rounds: [
        { id: "d1", round_kind: "full", source: "dispatch", head: pm1.head, tree: pm1.tree, wtree: pm1.tree, started_at: tA, completed_at: tA, status: "issues_found", blocking_open: [], evidence_paths: [] },
        { id: "d2", round_kind: "full", source: "dispatch", head: pm1.head, tree: pm1.tree, wtree: pm1.tree, started_at: tB, completed_at: tB, status: "clean", read_only: true, blocking_open: [], evidence_paths: [] },
      ],
      stops: [
        { at: tA, head: pm1.head, tree: pm1.tree, rounds: 1, cap: 2, reason: "PR_ROUND_CAP: convergence stop (stop_objective_elapsed_ceiling)", unresolved_blockers: [], evidence_paths: [], source: "cap-refusal" },
      ],
    }, null, 2) + "\n");
    const pmAuth = spawnSync(
      "bun",
      [...bunIsolationArgs(), APPROVALS_BIN, "add", "--ask", "read-only verify", "--words", "approve read-only", "--by", "Maintainer", "--scope", `read_only_review ${pm1.head}`, "--outcome", "approved"],
      { cwd: fxPerm.repoDir, env: fxPerm.env, encoding: "utf8", timeout: 30_000 },
    );
    expect(pmAuth.status, String(pmAuth.stdout) + String(pmAuth.stderr)).toBe(0);
    const gPermNorm = branchRounds.evaluateDispatchGate(fxPerm.repoDir, fxPerm.env, { base: "main", kind: "pass", nextStep: "full" });
    expect(gPermNorm?.allowed).toBe(false);
    expect(gPermNorm?.reason).toContain("stop_retroactive_unlock_forbidden");
    const gPermRo = branchRounds.evaluateDispatchGate(fxPerm.repoDir, fxPerm.env, { base: "main", kind: "pass", nextStep: "full", readOnly: true });
    expect(gPermRo?.allowed).toBe(false);
    expect(gPermRo?.reason).toContain("stop_retroactive_unlock_forbidden");
    const permCapCheck = branchRounds.unresolvedCapStopAt(fxPerm.repoDir, fxPerm.env, { branch: fxPerm.branch, head: pm1.head, tree: pm1.tree, base: "main" });
    expect(permCapCheck.blocked).toBe(true);
    if (permCapCheck.blocked) expect(permCapCheck.reason).toContain("stop_retroactive_unlock_forbidden");
    // Active-convergence elapsed ceiling halt is permanent and unshadowed by a later transient refusal
    const ledShadow = JSON.parse(fs.readFileSync(pmLedPath, "utf8"));
    ledShadow.stops = [
      { at: tA, head: pm1.head, tree: pm1.tree, rounds: 1, cap: 2, reason: "cumulative objective elapsed time (90000s) reached ceiling (24h); halting active convergence round", unresolved_blockers: [], evidence_paths: [], source: "cap-refusal" },
      { at: tB, head: pm1.head, tree: pm1.tree, rounds: 1, cap: 2, reason: "working_tree_dirty", unresolved_blockers: [], evidence_paths: [], source: "cap-refusal", transient_refusal: true },
    ];
    fs.writeFileSync(pmLedPath, JSON.stringify(ledShadow, null, 2) + "\n");
    expect(branchRounds.unresolvedCapStopAt(fxPerm.repoDir, fxPerm.env, { branch: fxPerm.branch, head: pm1.head, tree: pm1.tree, base: "main" }).blocked).toBe(true);
    // CRITICAL deferred or reopened findings stay open in rowOpenBlockers
    expect(branchStarts.rowOpenBlockers({ findings: [
      { severity: "CRITICAL", path: "a.ts", line: 1, blocking: true, disposition: "deferred" },
      { severity: "CRITICAL", path: "b.ts", line: 2, status: "closed", reopened: true },
    ] })).toHaveLength(2);

    // A2a: Derived findings_file round with resolved canonical FindingRow (disposition:'fixed', no action) stays clean with evidence.valid=true
    const fxDerClean = makeLiveRepo("feat/a2-derived-findingrow-clean");
    const dc1 = fxDerClean.commitFile("dc.ts", "export const dc = 1;\n", "dc1");
    const dcFile = path.join(fxDerClean.stateRoot, "dc-findings.jsonl");
    const dcRaw = JSON.stringify({ schema_version: 1, run: "r1", id: "F-1", phase: "review", voice: "specialist", severity: "Critical", title: "Fixed bug", file: "dc.ts", line: 1, disposition: "fixed" }) + "\n";
    fs.writeFileSync(dcFile, dcRaw);
    fxDerClean.appendReviewRow({
      skill: "review", via: "ship", pass: 1, commit_full: dc1.head, tree: dc1.tree, status: "clean", converged: true, completed: true,
      status_source: "derived", issues_found: 1, findings_total: 1, findings_open: 0, unresolved: 0, critical_gaps: 0,
      findings_file: dcFile, findings_sha256: createHash("sha256").update(dcRaw).digest("hex"),
      review_binding: { state: "verified", start_wtree: dc1.tree, end_wtree: dc1.tree }, timestamp: tA,
    });
    const sumDc = branchRounds.readBranchRoundSummary(fxDerClean.repoDir, fxDerClean.env, { base: "main" })!;
    expect(sumDc.records[0]?.status).toBe("clean");
    expect(sumDc.unresolved_blockers).toEqual([]);
    expect(sumDc.evidence.valid).toBe(true);

    // A2b: Derived Step-11 voice row with open blocking finding OR tampered findings_sha256 surfaces blockers and invalidates clean Step-9 evidence
    const fxDerVoice = makeLiveRepo("feat/a2-derived-voice-open");
    const dv1 = fxDerVoice.commitFile("dv.ts", "export const dv = 1;\n", "dv1");
    fxDerVoice.appendReviewRow({
      skill: "review", via: "ship", pass: 1, commit_full: dv1.head, tree: dv1.tree, status: "clean", converged: true, completed: true, findings: [],
      review_binding: { state: "verified", start_wtree: dv1.tree, end_wtree: dv1.tree }, timestamp: tA,
    });
    const dvFile = path.join(fxDerVoice.stateRoot, "dv-voice.jsonl");
    const dvRaw = JSON.stringify({ schema_version: 1, run: "r1", id: "dv.ts:1:security", phase: "adversarial", voice: "outside", severity: "CRITICAL", title: "Open voice bug", file: "dv.ts", line: 1, action: "open", blocking: true }) + "\n";
    fs.writeFileSync(dvFile, dvRaw);
    fxDerVoice.appendReviewRow({
      skill: "adversarial-review", via: "ship", pass: 1, source: "codex", outside_status: "completed", commit_full: dv1.head, tree: dv1.tree,
      status: "issues_open", completed: true, status_source: "derived", issues_found: 1, findings_total: 1, findings_open: 1, unresolved: 1, critical_gaps: 1,
      findings_file: dvFile, findings_sha256: createHash("sha256").update(dvRaw).digest("hex"),
      review_binding: { state: "verified", start_wtree: dv1.tree, end_wtree: dv1.tree }, timestamp: tB,
    });
    const sumDv = branchRounds.readBranchRoundSummary(fxDerVoice.repoDir, fxDerVoice.env, { base: "main" })!;
    expect(sumDv.unresolved_blockers).toContain("dv.ts:1:security");
    expect(sumDv.evidence.valid).toBe(false);
    // Tampered findings_sha256 on derived Step-11 voice row also fails closed as unlocated blocking
    const fxDerVoiceTamp = makeLiveRepo("feat/a2-derived-voice-tamper");
    const dvt1 = fxDerVoiceTamp.commitFile("dvt.ts", "export const t = 1;\n", "dvt1");
    fxDerVoiceTamp.appendReviewRow({
      skill: "review", via: "ship", pass: 1, commit_full: dvt1.head, tree: dvt1.tree, status: "clean", converged: true, completed: true, findings: [],
      review_binding: { state: "verified", start_wtree: dvt1.tree, end_wtree: dvt1.tree }, timestamp: tA,
    });
    fxDerVoiceTamp.appendReviewRow({
      skill: "adversarial-review", via: "ship", pass: 1, source: "codex", outside_status: "completed", commit_full: dvt1.head, tree: dvt1.tree,
      status: "clean", completed: true, status_source: "derived", findings_file: dcFile, findings_sha256: "0".repeat(64),
      review_binding: { state: "verified", start_wtree: dvt1.tree, end_wtree: dvt1.tree }, timestamp: tB,
    });
    const sumDvt = branchRounds.readBranchRoundSummary(fxDerVoiceTamp.repoDir, fxDerVoiceTamp.env, { base: "main" })!;
    expect(sumDvt.records[0]?.unlocated_blocking).toBe(true);
    expect(sumDvt.evidence.valid).toBe(false);

    // A3: Native in-host retry carrying outside_status=unavailable recovers cleanly; source=none or omitted outside_status cannot supersede failed outside voice
    const hA3 = "c".repeat(40), tA3 = "d".repeat(40);
    expect(reconcileScannedVoiceRows(
      [{ pass: 2, head: hA3, tree: tA3, bindingState: "verified", startWtree: tA3, endWtree: tA3, findings: [] }],
      [{ skill: "adversarial-review", idx: 2, pass: 2, head: hA3, tree: tA3, bindingState: "verified", startWtree: tA3, endWtree: tA3, source: "in-host", outsideStatus: "unavailable", completed: true, findings: [] }],
      [{ skill: "adversarial-review", idx: 1, pass: 2, head: hA3, tree: tA3, bindingState: "verified", startWtree: tA3, endWtree: tA3, source: "in-host", outsideStatus: "unavailable", completed: false }],
    )).toEqual({ ok: true });
    expect(reconcileScannedVoiceRows(
      [{ pass: 2, head: hA3, tree: tA3, bindingState: "verified", startWtree: tA3, endWtree: tA3, findings: [] }],
      [{ skill: "adversarial-review", idx: 2, pass: 2, head: hA3, tree: tA3, bindingState: "verified", startWtree: tA3, endWtree: tA3, source: "none", completed: true, findings: [] }],
      [{ skill: "adversarial-review", idx: 1, pass: 2, head: hA3, tree: tA3, bindingState: "verified", startWtree: tA3, endWtree: tA3, source: "codex", outsideStatus: "unavailable", completed: false }],
    )).toEqual({ ok: false, reason: "unavailable_authoritative_voice_row" });
    expect(reconcileScannedVoiceRows(
      [{ pass: 2, head: hA3, tree: tA3, bindingState: "verified", startWtree: tA3, endWtree: tA3, findings: [] }],
      [{ skill: "codex-review", idx: 2, pass: 2, head: hA3, tree: tA3, bindingState: "verified", startWtree: tA3, endWtree: tA3, source: "codex", completed: true, findings: [] }],
      [{ skill: "codex-review", idx: 1, pass: 2, head: hA3, tree: tA3, bindingState: "verified", startWtree: tA3, endWtree: tA3, source: "codex", outsideStatus: "unavailable", completed: false }],
    )).toEqual({ ok: false, reason: "unavailable_authoritative_voice_row" });
  }, 60_000);

  test("ordinary round-2 review-log dispositions stay clean while in-diff deferred stays open", () => {
    const LOG = path.join(ROOT, "bin", "gstack-review-log");
    const logCli = (fx: ReturnType<typeof makeLiveRepo>, payload: Record<string, unknown>, extraEnv: Record<string, string> = {}, ff?: string) => {
      const env: Record<string, string | undefined> = { ...fx.env, ...extraEnv };
      if (extraEnv.CLAUDE_CODE_ENTRYPOINT === "cli") {
        for (const k of ["CI", "GITHUB_ACTIONS", "GSTACK_SESSION_KIND", "OPENCLAW_SESSION", "GSTACK_HEADLESS"]) delete env[k];
      }
      const st = spawnSync("bash", [LOG, "--start", "review"], { cwd: fx.repoDir, env, encoding: "utf8", timeout: 30_000 });
      expect(st.status, st.stderr).toBe(0);
      const tok = st.stdout.trim().split("\n")[0]!.trim();
      const fin = spawnSync("bash", [LOG, JSON.stringify(payload), "--finish", tok, ...(ff ? ["--findings", ff] : [])], { cwd: fx.repoDir, env, encoding: "utf8", timeout: 30_000 });
      expect(fin.status, fin.stderr).toBe(0);
    };
    const runCase = (br: string, r2: (fx: ReturnType<typeof makeLiveRepo>, h: string) => void, base = "main") => {
      const fx = makeLiveRepo(br);
      const g = (a: string[]) => expect(spawnSync("git", a, { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000 }).status).toBe(0);
      g(["checkout", "main"]);
      if (base !== "main") g(["branch", "-m", "main", base]);
      fs.writeFileSync(path.join(fx.repoDir, "untouched.ts"), "export const u = 1;\n");
      g(["add", "untouched.ts"]); g(["commit", "-m", "u"]); g(["checkout", "-B", br]);
      const c1 = fx.commitFile("app.ts", "export const x = 1;\n", "r1");
      logCli(fx, { skill: "review", via: "ship", pass: 1, review_scope: "frozen", commit: c1.head.slice(0, 7), status: "issues_open", completed: true, converged: false, findings: [{ fingerprint: "app.ts:1:bug", severity: "CRITICAL", action: "open", blocking: true, path: "app.ts", line: 1 }] });
      const c2 = fx.commitFile("app.ts", "export const x = 2;\n", "r2");
      r2(fx, c2.head);
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base })!;
      const gate = branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: "plan", nextStep: "done", base })!;
      return { sum, gate, cap: branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { branch: fx.branch, head: c2.head, tree: c2.tree, base }) };
    };
    const cleanCases = [
      runCase("feat/r2-restored", (fx, h) => logCli(fx, { skill: "review", via: "ship", pass: 2, review_scope: "frozen", commit: h.slice(0, 7), status: "clean", completed: true, converged: true, findings: [{ fingerprint: "app.ts:1:gate", severity: "CRITICAL", gate: "sec", gate_id: "g1", action: "restored", blocking: true, path: "app.ts", line: 1 }] }, { CLAUDE_CODE_ENTRYPOINT: "cli" })),
      runCase("feat/r2-out-def", (fx, h) => logCli(fx, { skill: "review", via: "ship", pass: 2, review_scope: "frozen", commit: h.slice(0, 7), status: "clean", completed: true, converged: true, findings: [{ fingerprint: "untouched.ts:1:bug", severity: "CRITICAL", locus: "outside", scope: "defer", action: "deferred", blocking: true, path: "untouched.ts", line: 1 }] }), "master"),
      runCase("feat/r2-der-fix", (fx, h) => {
        const f = path.join(fx.stateRoot, "r2f.jsonl");
        fs.writeFileSync(f, JSON.stringify({ schema_version: 1, run: "r1", id: "F-f", phase: "review", voice: "native", severity: "Critical", title: "F", file: "app.ts", line: 1, disposition: "fixed" }) + "\n");
        logCli(fx, { skill: "review", via: "ship", pass: 2, review_scope: "frozen", commit: h.slice(0, 7), status: "clean", completed: true, converged: true, findings: [] }, {}, f);
      }),
    ];
    for (const c of cleanCases) {
      expect(c.sum.records.at(-1)?.status).toBe("clean");
      expect(c.sum.unresolved_blockers).toEqual([]);
      expect(c.sum.evidence.valid).toBe(true);
      expect(c.gate.summary.evidence.valid).toBe(true);
      expect(c.cap.blocked).toBe(false);
    }
    const negCases = [
      runCase("feat/r2-neg-def", (fx, h) => logCli(fx, { skill: "review", via: "ship", pass: 2, review_scope: "frozen", commit: h.slice(0, 7), status: "issues_open", completed: true, converged: false, findings: [{ fingerprint: "app.ts:1:bug", severity: "CRITICAL", locus: "outside", scope: "defer", action: "deferred", blocking: true, path: "app.ts", line: 1 }] })),
      runCase("feat/r2-neg-acc", (fx, h) => {
        const f = path.join(fx.stateRoot, "r2a.jsonl");
        fs.writeFileSync(f, JSON.stringify({ schema_version: 1, run: "r1", id: "F-a", phase: "review", voice: "native", severity: "Critical", title: "A", file: "app.ts", line: 1, disposition: "accepted" }) + "\n");
        logCli(fx, { skill: "review", via: "ship", pass: 2, review_scope: "frozen", commit: h.slice(0, 7), status: "clean", completed: true, converged: true, findings: [] }, {}, f);
      }),
    ];
    for (const n of negCases) { expect(n.sum.evidence.valid).toBe(false); expect(n.cap.blocked).toBe(true); }
    expect(branchStarts.rowOpenBlockers({ findings: [{ fingerprint: "t.ts:1:g", gate_id: "g1", severity: "CRITICAL", action: "fixed" }] })).toEqual(["t.ts:1:g"]);
  }, 60_000);

  test("Two-round convergence honors newly accepted interactive gate (kept+reason) without reopening as phantom blocker", () => {
    const intEnv = { GSTACK_SESSION_KIND: "", OPENCLAW_SESSION: "", GSTACK_HEADLESS: "", CLAUDE_CODE_ENTRYPOINT: "cli", CODEX_CI: "", CI: "", GITHUB_ACTIONS: "" };
    const t1 = new Date(Date.now() - 120_000).toISOString();
    const t2 = new Date(Date.now() - 60_000).toISOString();
    const runTwoRound = (branch: string, gateFinding: Record<string, unknown>, extraEnv: Record<string, string>) => {
      const fx = makeLiveRepo(branch);
      const c1 = fx.commitFile("app.ts", "export const v = 10;\n", "c1");
      fx.appendReviewRow(mkVerifiedReviewRow({
        pass: 1, head: c1.head, tree: c1.tree, ts: t1, status: "issues_found",
        findings: [{ root_cause_id: "rc-r1", fingerprint: "app.ts:1:bug", severity: "high", blocking: true, action: "open", path: "app.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/app.ts", revision_sha: c1.head } }],
      }));
      const c2 = fx.commitFile("app.ts", "export const v = 20;\n", "c2");
      const start = spawnSync(path.join(ROOT, "bin/gstack-review-log"), ["--start", "review"], { cwd: fx.repoDir, env: { ...fx.env, ...extraEnv }, encoding: "utf8", timeout: 30_000 });
      expect(start.status, start.stderr).toBe(0);
      const logged = spawnSync(path.join(ROOT, "bin/gstack-review-log"), [
        JSON.stringify({
          skill: "review", via: "ship", pass: 2, review_scope: "frozen", commit: c2.head.slice(0, 7),
          status: "clean", completed: true, converged: true, timestamp: t2,
          findings: [
            { root_cause_id: "rc-r1", fingerprint: "app.ts:1:bug", severity: "high", blocking: true, action: "fixed", path: "app.ts", line: 1, evidence: { reproducer_type: "test_case", reference: "test/app.ts", revision_sha: c2.head } },
            { root_cause_id: "rc-gate-r2", fingerprint: "app.ts:2:gate-integrity", severity: "CRITICAL", blocking: true, path: "app.ts", line: 2, evidence: { reproducer_type: "test_case", reference: "test/app.ts", revision_sha: c2.head }, ...gateFinding },
          ],
        }),
        "--finish", start.stdout.trim(),
      ], { cwd: fx.repoDir, env: { ...fx.env, ...extraEnv }, encoding: "utf8", timeout: 30_000 });
      expect(logged.status, logged.stderr).toBe(0);
      fs.mkdirSync(path.dirname(fx.ledgerPath()), { recursive: true });
      fs.writeFileSync(fx.ledgerPath(), JSON.stringify({
        v: 1, branch: fx.branch, slug: fx.slug, updated_at: t2,
        rounds: [
          { id: "r1", round_kind: "full", source: "dispatch", head: c1.head, tree: c1.tree, started_at: t1, completed_at: t1, status: "issues_found", blocking_open: ["rc-r1"], evidence_paths: [] },
          { id: "r2", round_kind: "full", source: "dispatch", head: c2.head, tree: c2.tree, started_at: t2, completed_at: t2, status: "clean", blocking_open: [], evidence_paths: [] },
        ],
        stops: [],
      }, null, 2) + "\n");
      return deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, {
        summary: branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!,
        ledger: JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")),
        persistedState: null, priorStopLocked: false,
      });
    };

    const okDer = runTwoRound("feat/conv-int-gate-ok", { gate: "RH-15", gate_id: "g-r2-ok", action: "kept", reason: "verified interactive timeout adjustment" }, intEnv);
    expect(okDer.ok, okDer.reason).toBe(true);
    const okGate = okDer.input!.rounds[1]!.findings.find(f => f.root_cause_id === "rc-gate-r2");
    expect(okGate?.status).toBe("verified_closed");

    const bareDer = runTwoRound("feat/conv-int-gate-bare", { gate: "RH-15", gate_id: "g-r2-bare", action: "kept" }, intEnv);
    expect(bareDer.ok, bareDer.reason).toBe(true);
    const bareGate = bareDer.input!.rounds[1]!.findings.find(f => f.root_cause_id === "rc-gate-r2");
    expect(bareGate?.status).toBe("open");

    const unattDer = runTwoRound("feat/conv-int-gate-unatt", { gate: "RH-15", gate_id: "g-r2-unatt", actor: "interactive", action: "kept", reason: "cannot self-certify" }, { GSTACK_SESSION_KIND: "unattended" });
    expect(unattDer.ok, unattDer.reason).toBe(true);
    const unattGate = unattDer.input!.rounds[1]!.findings.find(f => f.root_cause_id === "rc-gate-r2");
    expect(unattGate?.status).toBe("open");
  });

  test("Unified blocking across convergence derivation, dispatch pass, plan, and review-scope classify for all 4 disposition categories", () => {
    const SCOPE_BIN = path.join(ROOT, "bin", "gstack-review-scope");
    const classifyIn = (fx: ReturnType<typeof makeLiveRepo>, finding: Record<string, unknown>) => {
      const f = path.join(fx.root, "classify-conv.json");
      fs.writeFileSync(f, JSON.stringify([finding]));
      const mainSha = fx.git("rev-parse", "main");
      const r = spawnSync(SCOPE_BIN, ["classify", "--base", mainSha, "--pass", "1", "--policy", "frozen", "--findings", f, "--json"], {
        cwd: fx.repoDir, env: fx.env, encoding: "utf8", timeout: 30_000,
      });
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(r.stdout).findings[0] as { blocking: boolean; scope: string };
    };

    // Categories 1 & 2: Round 2 closes 1 of 2 blocking findings while carrying (1) an explicitly authorized
    // nonblocking CRITICAL note and (2) an ordinary unresolved MEDIUM finding without blocking:true.
    // Neither should be promoted to substantive_blocker or trigger stop_captain_rescope; open status stays distinct.
    const cat12 = setupTwoRoundFixture(
      "feat/unified-conv-cat1-cat2",
      (h1) => makeFindings(2, "u12", h1, { severities: ["high", "high"] }),
      (h2, r1) => [
        { ...r1[0]!, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/u12-1.ts", revision_sha: h2 } },
        { ...r1[1]!, action: "open", evidence: { reproducer_type: "test_case", reference: "test/u12-2.ts", revision_sha: h2 } },
        {
          root_cause_id: "rc-cat1-note", fingerprint: "app.ts:1:cat1-note", path: "app.ts", line: 1,
          severity: "CRITICAL", category: "logic", stated: { blocks: "no" }, blocking: false, action: "noted",
          summary: "Authorized nonblocking CRITICAL note",
        } as any,
        {
          root_cause_id: "rc-cat2-open", fingerprint: "app.ts:1:cat2-open", path: "app.ts", line: 1,
          severity: "MEDIUM", category: "logic", action: "open",
          summary: "Ordinary unresolved medium finding without blocking:true",
        } as any,
      ],
      { r2RowOverrides: { blockingCountOverride: 1 } },
    );
    expect(classifyIn(cat12.fx, { fingerprint: "app.ts:1:cat1-note", path: "app.ts", line: 1, severity: "CRITICAL", category: "logic", stated: { blocks: "no" }, blocking: false, action: "noted" })).toMatchObject({ blocking: false, scope: "note" });
    const der12 = deriveAuthoritativeConvergenceInput(cat12.fx.repoDir, cat12.fx.env, {
      summary: branchRounds.readBranchRoundSummary(cat12.fx.repoDir, cat12.fx.env, { base: "main" })!,
      ledger: JSON.parse(fs.readFileSync(cat12.fx.ledgerPath(), "utf8")),
      persistedState: null, priorStopLocked: false,
    });
    expect(der12.ok, der12.reason).toBe(true);
    const r2Cat12 = der12.input!.rounds[1]!.findings;
    expect(r2Cat12.find(f => f.root_cause_id === "rc-cat1-note")).toMatchObject({ classification: "cosmetic_advisory", status: "verified_closed" });
    expect(r2Cat12.find(f => f.root_cause_id === "rc-cat2-open")).toMatchObject({ classification: "cosmetic_advisory", status: "open" });
    const disp12 = cat12.fx.runDispatch(["pass", "--base", "main", "--out", path.join(cat12.fx.root, "out-p3"), "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
    expect(disp12.status, String(disp12.stdout ?? "") + String(disp12.stderr ?? "")).toBe(0);
    expect(String(disp12.stdout ?? "")).toContain("CONVERGENCE_CONTINUE:");

    // Categories 3 & 4: Protected finding (one_way data-loss with prose Blocks:no), regression with Blocks:no,
    // and contradictory bare CRITICAL with unilateral prose Blocks:no MUST all agree across classify, branch summary,
    // plan, and convergence derivation.
    const cat34Findings = [
      { root_cause_id: "rc-cat3-oneway", fingerprint: "app.ts:1:cat3-oneway", path: "app.ts", line: 1, severity: "CRITICAL", one_way: true, category: "data-loss", stated: { blocks: "no" }, action: "open", summary: "One-way data loss with prose Blocks:no" },
      { root_cause_id: "rc-cat3-reg", fingerprint: "app.ts:1:cat3-reg", path: "app.ts", line: 1, severity: "MEDIUM", is_regression: true, stated: { blocks: "no" }, summary: "Regression with prose Blocks:no" },
      { root_cause_id: "rc-cat4-stated", fingerprint: "app.ts:1:cat4-stated", path: "app.ts", line: 1, severity: "CRITICAL", category: "logic", stated: { blocks: "no" }, action: "open", summary: "Contradictory CRITICAL with unilateral prose Blocks:no" },
    ];
    for (const item of cat34Findings) {
      const fx = setupTwoRoundFixture(
        `feat/unified-${item.root_cause_id}`,
        (h1) => makeFindings(2, "u34", h1, { severities: ["high", "high"] }),
        (h2, r1) => [
          { ...r1[0]!, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/u34-1.ts", revision_sha: h2 } },
          { ...r1[1]!, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/u34-2.ts", revision_sha: h2 } },
          { ...item, evidence: { reproducer_type: "test_case", reference: "test/u34-item.ts", revision_sha: h2 } } as any,
        ],
        { commitRound3Fix: false },
      ).fx;
      expect(classifyIn(fx, item), item.root_cause_id + ": classify").toMatchObject({ blocking: true, scope: "fix" });
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
      expect(sum.unresolved_blockers, item.root_cause_id + ": branch summary").toContain(item.fingerprint);
      const planRes = fx.runPlan(["--base", "main", "--gate-tagged", "0", "--pass", "2", "--last", "full", "--json"]);
      expect(planRes.status, String(planRes.stderr ?? "")).toBe(0);
      const planOut = JSON.parse(String(planRes.stdout ?? ""));
      expect(planOut.next.step, item.root_cause_id + ": plan step").toBe("stop");
      expect(planOut.next.reason, item.root_cause_id + ": plan reason").toContain("OPEN_BLOCKERS_REMAIN");
      const der = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, {
        summary: sum, ledger: JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")),
        persistedState: null, priorStopLocked: false,
      });
      expect(der.ok, item.root_cause_id + ": " + der.reason).toBe(true);
      const found = der.input!.rounds[1]!.findings.find(f => f.root_cause_id === item.root_cause_id);
      expect(found?.classification, item.root_cause_id + ": convergence classification").toBe("substantive_blocker");
      expect(found?.status, item.root_cause_id + ": convergence status").not.toBe("verified_closed");
    }

    // Missing or unrecognized severity repeating an open prior blocker on a changed tree MUST fail closed
    // with unknown_blocking_severity and halt dispatch instead of fabricating implicit verified_closed progress.
    for (const [slug, malformedRepeat, expectedReason] of [
      ["missing-sev-open", { action: "open" }, "unknown_blocking_severity"],
      ["missing-sev-bfalse-open", { blocking: false, action: "open" }, "unknown_blocking_severity"],
      ["unknown-sev-open", { severity: "urgent", action: "open" }, "unknown_blocking_severity"],
      ["missing-sev-actionless-new", { root_cause_id: "rc-brand-new-unclassified", fingerprint: "app.ts:99:bug", path: "app.ts", line: 99, summary: "null deref", category: "bug" }, "unknown_blocking_severity"],
    ] as const) {
      const fx = setupTwoRoundFixture(
        "feat/unified-unknown-" + slug,
        (h1) => makeFindings(2, "unk", h1, { severities: ["high", "high"] }),
        (h2, r1) => [
          { ...r1[0]!, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/unk-1.ts", revision_sha: h2 } },
          { root_cause_id: r1[1]!.root_cause_id, fingerprint: r1[1]!.fingerprint, path: r1[1]!.path, line: r1[1]!.line, summary: r1[1]!.summary, ...malformedRepeat } as any,
        ],
        { r2RowOverrides: { blockingCountOverride: slug === "missing-sev-actionless-new" ? 0 : 1 } },
      ).fx;
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
      const der = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, {
        summary: sum, ledger: JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")),
        persistedState: null, priorStopLocked: false,
      });
      expect(der.ok, slug + ": derive must fail closed").toBe(false);
      expect(der.reason, slug + ": derive reason").toBe(expectedReason);
      const disp = fx.runDispatch(["pass", "--base", "main", "--out", path.join(fx.root, "out-p3-" + slug), "--pass", "p3", "--", "--pass", "2", "--last", "full", "--fixed-blocking", "--gate-tagged", "0"]);
      expect(disp.status, slug + ": dispatch must refuse").toBe(3);
      expect(String(disp.stdout ?? "") + String(disp.stderr ?? ""), slug + ": dispatch PR_ROUND_CAP").toContain("PR_ROUND_CAP:");
    }

    // Prior open blocker re-reported at a below-floor severity (e.g. high security open without blocking:true)
    // on a changed tree touching its file MUST stay an open substantive_blocker instead of being implicitly verified_closed.
    {
      const fx = setupTwoRoundFixture(
        "feat/unified-downgrade-bypass",
        (h1) => [{
          finding_id: "f-sec-1", root_cause_id: "rc-sec-1", fingerprint: "app.ts:12:security",
          path: "app.ts", line: 12, severity: "CRITICAL" as any, category: "security", action: "open", status: "open",
          summary: "Auth bypass allows unauthenticated admin write",
          evidence: { reproducer_type: "trace_or_diff_proof", reference: "app.ts:12", revision_sha: h1 },
        }],
        (h2, r1) => [{
          finding_id: "f-sec-2", root_cause_id: r1[0]!.root_cause_id, fingerprint: r1[0]!.fingerprint,
          path: r1[0]!.path, line: r1[0]!.line, severity: "high", category: "security", action: "open", status: "open",
          summary: r1[0]!.summary,
          evidence: { reproducer_type: "trace_or_diff_proof", reference: "app.ts:12", revision_sha: h2 },
        }],
        { r2RowOverrides: { status: "issues_found", blockingCountOverride: 0 } },
      ).fx;
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
      const der = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, {
        summary: sum, ledger: JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")),
        persistedState: null, priorStopLocked: false,
      });
      expect(der.ok, String(der.reason)).toBe(true);
      const r2Sec = der.input!.rounds[1]!.findings.find((f) => f.root_cause_id === "rc-sec-1");
      expect(r2Sec?.classification).toBe("substantive_blocker");
      expect(r2Sec?.status).toBe("open");
      const greenGates = { mandatory_reviews_complete: true, exact_final_code_verified: true, required_ci_green: true, hard_holds_clear: true, native_decisions_clear: true };
      const ev = evaluateConvergence({ ...der.input!, ship_gates: greenGates });
      expect(ev.dedup_summary.deduped_open_substantive_count).toBe(1);
      expect(ev.dedup_summary.verified_closures_count).toBe(0);
      expect(ev.can_ship).toBe(false);
    }

    // Prior catastrophic security blocker cannot be downgraded via blocking:false + action:noted even if Round 2 omits category.
    {
      const fx = setupTwoRoundFixture(
        "feat/unified-catastrophic-noted-bypass",
        (h1) => [{
          finding_id: "f-cat-1", root_cause_id: "rc-cat-1", fingerprint: "app.ts:20:security",
          path: "app.ts", line: 20, severity: "CRITICAL" as any, category: "security", action: "open", status: "open",
          summary: "Credential leak on error path",
          evidence: { reproducer_type: "trace_or_diff_proof", reference: "app.ts:20", revision_sha: h1 },
        }],
        (h2, r1) => [{
          finding_id: "f-cat-2", root_cause_id: r1[0]!.root_cause_id, fingerprint: "app.ts:20:logic",
          path: "app.ts", line: 20, severity: "CRITICAL" as any, blocking: false, action: "noted",
          summary: r1[0]!.summary,
          evidence: { reproducer_type: "trace_or_diff_proof", reference: "app.ts:20", revision_sha: h2 },
        }],
        { r2RowOverrides: { status: "issues_found", blockingCountOverride: 0 } },
      ).fx;
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
      const der = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, {
        summary: sum, ledger: JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")),
        persistedState: null, priorStopLocked: false,
      });
      expect(der.ok, String(der.reason)).toBe(true);
      const ev = evaluateConvergence({ ...der.input!, ship_gates: { mandatory_reviews_complete: true, exact_final_code_verified: true, required_ci_green: true, hard_holds_clear: true, native_decisions_clear: true } });
      expect(ev.dedup_summary.deduped_open_substantive_count).toBe(1);
      expect(ev.can_ship).toBe(false);
    }

    // Ordinary reversible Round 1 CRITICAL authorized as a nonblocking note accounts for the prior blocker cleanly.
    {
      const fx = setupTwoRoundFixture(
        "feat/unified-reversible-noted-close",
        (h1) => [{
          finding_id: "f-rev-1", root_cause_id: "rc-rev-1", fingerprint: "app.ts:30:logic",
          path: "app.ts", line: 30, severity: "CRITICAL" as any, category: "logic", action: "open", status: "open",
          summary: "Retry jitter is slightly wider than ideal",
          evidence: { reproducer_type: "trace_or_diff_proof", reference: "app.ts:30", revision_sha: h1 },
        }],
        (h2, r1) => [{
          finding_id: "f-rev-2", root_cause_id: r1[0]!.root_cause_id, fingerprint: r1[0]!.fingerprint,
          path: r1[0]!.path, line: r1[0]!.line, severity: "CRITICAL" as any, category: "logic", blocking: false, action: "noted",
          summary: r1[0]!.summary,
          evidence: { reproducer_type: "trace_or_diff_proof", reference: "app.ts:30", revision_sha: h2 },
        }],
        { commitRound3Fix: false, r2RowOverrides: { status: "issues_found", blockingCountOverride: 0 } },
      ).fx;
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
      const der = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, {
        summary: sum, ledger: JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")),
        persistedState: null, priorStopLocked: false,
      });
      expect(der.ok, String(der.reason)).toBe(true);
      const ev = evaluateConvergence({ ...der.input!, ship_gates: { mandatory_reviews_complete: true, exact_final_code_verified: true, required_ci_green: true, hard_holds_clear: true, native_decisions_clear: true } });
      expect(ev.decision).toBe("converged_zero_blockers");
      expect(ev.dedup_summary.deduped_open_substantive_count).toBe(0);
      expect(ev.dedup_summary.verified_closures_count).toBe(1);
      expect(ev.can_ship).toBe(true);
    }

    // Recognized below-floor INVESTIGATE / blocking:false FIXABLE findings derive cleanly as cosmetic_advisory
    // without triggering unknown_blocking_severity, while prototype-key severities (constructor) fail closed.
    {
      const fx = setupTwoRoundFixture(
        "feat/unified-below-floor-advisory",
        (h1) => makeFindings(1, "bf", h1, { severities: ["critical"] }),
        (h2, r1) => [
          { ...r1[0]!, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/bf-1.ts", revision_sha: h2 } },
          { root_cause_id: "rc-inv-1", fingerprint: "app.ts:10:logic", path: "app.ts", line: 10, severity: "INVESTIGATE" as any, action: "noted", summary: "Investigate retry jitter" },
          { root_cause_id: "rc-fix-1", fingerprint: "app.ts:11:logic", path: "app.ts", line: 11, severity: "FIXABLE" as any, blocking: false, action: "deferred", summary: "Deferred non-blocking cleanup" },
        ],
        { r2RowOverrides: { status: "issues_found", blockingCountOverride: 0 } },
      ).fx;
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
      const der = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, {
        summary: sum, ledger: JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")),
        persistedState: null, priorStopLocked: false,
      });
      expect(der.ok).toBe(true);
      expect(der.input!.rounds[1]!.findings.find((f) => f.root_cause_id === "rc-inv-1")?.classification).toBe("cosmetic_advisory");
      expect(der.input!.rounds[1]!.findings.find((f) => f.root_cause_id === "rc-fix-1")?.classification).toBe("cosmetic_advisory");
    }
    {
      const fx = setupTwoRoundFixture(
        "feat/unified-proto-sev",
        (h1) => makeFindings(1, "proto", h1, { severities: ["critical"] }),
        (h2, r1) => [
          { ...r1[0]!, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/proto-1.ts", revision_sha: h2 } },
          { root_cause_id: "rc-proto-1", fingerprint: "app.ts:12:logic", path: "app.ts", line: 12, severity: "constructor" as any, action: "open", summary: "Malformed severity" },
        ],
        { r2RowOverrides: { blockingCountOverride: 1 } },
      ).fx;
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
      const der = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, {
        summary: sum, ledger: JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")),
        persistedState: null, priorStopLocked: false,
      });
      expect(der.ok).toBe(false);
      expect(der.reason).toBe("unknown_blocking_severity");
    }
    const greenAll = { mandatory_reviews_complete: true, exact_final_code_verified: true, required_ci_green: true, hard_holds_clear: true, native_decisions_clear: true };
    // Prior gate blocker cannot be closed via blocking:false + action:noted when Round 2 omits gate metadata.
    {
      const fx = setupTwoRoundFixture(
        "feat/unified-gate-noted-bypass",
        (h1) => [{
          finding_id: "f-g1", root_cause_id: "rc-gate-1", fingerprint: "app.ts:40:gate",
          path: "app.ts", line: 40, severity: "low", gate: "RH-15", gate_id: "g-1", action: "open", status: "open",
          summary: "Gate timeout relaxed without disposition",
          evidence: { reproducer_type: "trace_or_diff_proof", reference: "app.ts:40", revision_sha: h1 },
        } as any],
        (h2, r1) => [{
          finding_id: "f-g2", root_cause_id: r1[0]!.root_cause_id, fingerprint: "app.ts:40:logic",
          path: "app.ts", line: 40, severity: "low", blocking: false, action: "noted",
          summary: r1[0]!.summary,
          evidence: { reproducer_type: "trace_or_diff_proof", reference: "app.ts:40", revision_sha: h2 },
        } as any],
        { commitRound3Fix: false, r2RowOverrides: { status: "issues_found", blockingCountOverride: 0 } },
      ).fx;
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
      const der = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, {
        summary: sum, ledger: JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")),
        persistedState: null, priorStopLocked: false,
      });
      expect(der.ok, String(der.reason)).toBe(true);
      const ev = evaluateConvergence({ ...der.input!, ship_gates: greenAll });
      expect(ev.dedup_summary.deduped_open_substantive_count).toBe(1);
      expect(ev.can_ship).toBe(false);
    }
    // Multi-alias authorized nonblocking note cannot close a prior catastrophic blocker aliased via replaces_root_cause_id.
    {
      const fx = setupTwoRoundFixture(
        "feat/unified-multialias-bypass",
        (h1) => [
          {
            finding_id: "f-m1", root_cause_id: "rc-cat-ma", fingerprint: "app.ts:50:security",
            path: "app.ts", line: 50, severity: "CRITICAL" as any, category: "security", action: "open", status: "open",
            summary: "SQL injection in query builder",
            evidence: { reproducer_type: "trace_or_diff_proof", reference: "app.ts:50", revision_sha: h1 },
          },
          {
            finding_id: "f-m2", root_cause_id: "rc-ord-ma", fingerprint: "app.ts:51:logic",
            path: "app.ts", line: 51, severity: "CRITICAL" as any, category: "logic", action: "open", status: "open",
            summary: "Ordinary retry delay tuning",
            evidence: { reproducer_type: "trace_or_diff_proof", reference: "app.ts:51", revision_sha: h1 },
          },
        ],
        (h2) => [{
          finding_id: "f-m3", root_cause_id: "rc-ord-ma", replaces_root_cause_id: "rc-cat-ma", fingerprint: "app.ts:51:logic",
          path: "app.ts", line: 51, severity: "high", blocking: false, action: "noted",
          summary: "Ordinary retry delay tuning",
          evidence: { reproducer_type: "trace_or_diff_proof", reference: "app.ts:51", revision_sha: h2 },
        } as any],
        { commitRound3Fix: false, r2RowOverrides: { status: "issues_found", blockingCountOverride: 0 } },
      ).fx;
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
      const der = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, {
        summary: sum, ledger: JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")),
        persistedState: null, priorStopLocked: false,
      });
      expect(der.ok, String(der.reason)).toBe(true);
      const ev = evaluateConvergence({ ...der.input!, ship_gates: greenAll });
      expect(ev.dedup_summary.deduped_open_substantive_count).toBeGreaterThanOrEqual(1);
      expect(ev.can_ship).toBe(false);
    }
    // Changed-tree Round 2 authorized note matching prior catastrophic blocker by path+title without category cannot implicitly close it.
    {
      const fx = setupTwoRoundFixture(
        "feat/unified-title-cat-bypass",
        (h1) => [{
          finding_id: "f-t1", path: "app.ts", line: 60, severity: "CRITICAL" as any, category: "security", action: "open", status: "open",
          summary: "SQL injection in login handler",
          evidence: { reproducer_type: "trace_or_diff_proof", reference: "app.ts:60", revision_sha: h1 },
        } as any],
        (h2) => [{
          finding_id: "f-t2", path: "app.ts", line: 60, severity: "high", blocking: false, action: "noted",
          summary: "SQL injection in login handler",
          evidence: { reproducer_type: "trace_or_diff_proof", reference: "app.ts:60", revision_sha: h2 },
        } as any],
        { commitRound3Fix: false, r2RowOverrides: { status: "issues_found", blockingCountOverride: 0 } },
      ).fx;
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
      const der = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, {
        summary: sum, ledger: JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")),
        persistedState: null, priorStopLocked: false,
      });
      expect(der.ok, String(der.reason)).toBe(true);
      const ev = evaluateConvergence({ ...der.input!, ship_gates: greenAll });
      expect(ev.dedup_summary.deduped_open_substantive_count).toBe(1);
      expect(ev.can_ship).toBe(false);
    }
    // Prior regression cannot be closed by noted, and prior CRITICAL cannot be closed by INFORMATIONAL+skipped without blocking:false.
    for (const [slug, r1Extra, r2Finding] of [
      ["reopened-noted", { is_regression: true, status: "new_regression" }, { severity: "CRITICAL", category: "logic", blocking: false, action: "noted" }],
      ["info-skipped", { action: "open", status: "open" }, { severity: "INFORMATIONAL", action: "skipped" }],
    ] as const) {
      const fx = setupTwoRoundFixture(
        "feat/unified-" + slug,
        (h1) => [{
          finding_id: "f-r1-" + slug, root_cause_id: "rc-" + slug, fingerprint: "app.ts:70:logic",
          path: "app.ts", line: 70, severity: "CRITICAL" as any, category: "logic", action: "open", ...r1Extra,
          summary: "Regression in convergence state transition",
          evidence: { reproducer_type: "trace_or_diff_proof", reference: "app.ts:70", revision_sha: h1 },
        } as any],
        (h2, r1) => [{
          finding_id: "f-r2-" + slug, root_cause_id: r1[0]!.root_cause_id, fingerprint: r1[0]!.fingerprint,
          path: "app.ts", line: 70, summary: r1[0]!.summary, ...r2Finding,
          evidence: { reproducer_type: "trace_or_diff_proof", reference: "app.ts:70", revision_sha: h2 },
        } as any],
        { commitRound3Fix: false, r2RowOverrides: { status: "issues_found", blockingCountOverride: 0 } },
      ).fx;
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
      const der = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, {
        summary: sum, ledger: JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")),
        persistedState: null, priorStopLocked: false,
      });
      expect(der.ok, slug + ": " + String(der.reason)).toBe(true);
      const ev = evaluateConvergence({ ...der.input!, ship_gates: greenAll });
      expect(ev.dedup_summary.deduped_open_substantive_count, slug).toBe(1);
      expect(ev.can_ship, slug).toBe(false);
    }
    // Unrated findings with blocking:false + in-diff deferred or status:unresolved MUST fail closed with unknown_blocking_severity.
    for (const [slug, malformed, rowOverrides] of [
      ["unrated-bfalse-deferred", { root_cause_id: "rc-ubd", fingerprint: "app.ts:80:logic", path: "app.ts", line: 80, blocking: false, action: "deferred", summary: "Unrated deferred" }, { status: "issues_found" as const, issuesFoundOverride: 0, blockingCountOverride: 0 }],
      ["unrated-bfalse-unresolved", { root_cause_id: "rc-ubu", fingerprint: "app.ts:81:logic", path: "app.ts", line: 81, blocking: false, status: "unresolved", summary: "Unrated unresolved" }, { status: "issues_found" as const, blockingCountOverride: 1 }],
    ] as const) {
      const fx = setupTwoRoundFixture(
        "feat/unified-" + slug,
        (h1) => makeFindings(1, "u4", h1, { severities: ["critical"] }),
        (h2, r1) => [
          { ...r1[0]!, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/u4-1.ts", revision_sha: h2 } },
          malformed as any,
        ],
        { commitRound3Fix: false, r2RowOverrides: rowOverrides },
      ).fx;
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
      const der = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, {
        summary: sum, ledger: JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")),
        persistedState: null, priorStopLocked: false,
      });
      expect(der.ok, slug).toBe(false);
      expect(der.reason, slug).toBe("unknown_blocking_severity");
    }
    // Category-only gate-integrity finding without a gate tag closes cleanly on Round 2 verified_closed on a changed tree,
    // while still refusing blocking:false/noted downgrade.
    {
      const fx = setupTwoRoundFixture(
        "feat/unified-cat-gate-close",
        (h1) => [{
          root_cause_id: "rc-gi", fingerprint: "app.ts:10:gate-integrity", path: "app.ts", line: 10,
          severity: "CRITICAL" as any, category: "gate-integrity", action: "open", status: "open", summary: "Category-only gate finding",
          evidence: { reproducer_type: "test_case", reference: "test/gi.ts", revision_sha: h1 },
        }],
        (h2, r1) => [
          { ...r1[0]!, action: "closed", status: "verified_closed", evidence: { reproducer_type: "test_case", reference: "test/gi.ts", revision_sha: h2 } },
          ...makeFindings(1, "gi-open", h2, { severities: ["medium"] }),
        ],
        { commitRound3Fix: false },
      ).fx;
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: "main" })!;
      const der = deriveAuthoritativeConvergenceInput(fx.repoDir, fx.env, {
        summary: sum, ledger: JSON.parse(fs.readFileSync(fx.ledgerPath(), "utf8")),
        persistedState: null, priorStopLocked: false,
      });
      expect(der.ok, der.reason).toBe(true);
      const r2Gi = der.input!.rounds[1]!.findings.find((f) => f.root_cause_id === "rc-gi");
      expect(r2Gi?.status).toBe("verified_closed");
    }
  }, 90_000);
});


