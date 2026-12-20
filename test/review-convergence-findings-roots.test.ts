import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bunIsolationArgs } from "../lib/bun-isolation";
import {
  bindReview,
  captureReviewStart,
  deriveFromFindings,
  MAX_AUTHORITATIVE_FINDINGS_FILE_BYTES,
  reviewFindingsDirForToken,
  ReviewLogError,
  validateAuthoritativeFindingsPath,
} from "../lib/review-evidence";
import { resolveAuthoritativeRowFindings } from "../lib/review-convergence-approvals";

const ROOT = path.resolve(import.meta.dir, "..");
const REVLOG = path.join(ROOT, "bin", "gstack-review-log");
const ENV_KEYS = ["HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP", "GSTACK_STATE_ROOT", "GSTACK_HOME"] as const;

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8", timeout: 15_000 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function withEnv<T>(overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>, fn: () => T): T {
  const prev = new Map<string, string | undefined>();
  for (const k of ENV_KEYS) {
    prev.set(k, process.env[k]);
    if (k in overrides) {
      const val = overrides[k];
      if (val === undefined) delete process.env[k];
      else process.env[k] = val;
    }
  }
  try {
    return fn();
  } finally {
    for (const [k, val] of prev) {
      if (val === undefined) delete process.env[k];
      else process.env[k] = val;
    }
  }
}

interface FreshShipReadResult {
  pid: number;
  rowCount: number;
  directOk: boolean | null;
  directReason: string | null;
  directFindings: number;
  evidenceValid: boolean | null;
  evidenceReason: string | null;
  freshnessStatus: string | null;
  headMatchesRow: boolean | null;
}

function runFreshShipRead(repoDir: string, env: NodeJS.ProcessEnv): FreshShipReadResult {
  const script = [
    'import { spawnSync } from "node:child_process";',
    'import * as fs from "node:fs";',
    'import * as path from "node:path";',
    `import { readBranchRoundSummary } from ${JSON.stringify(path.join(ROOT, "lib", "branch-review-rounds.ts"))};`,
    `import { resolveAuthoritativeRowFindings } from ${JSON.stringify(path.join(ROOT, "lib", "review-convergence-approvals.ts"))};`,
    `import { reviewFreshness } from ${JSON.stringify(path.join(ROOT, "lib", "review-evidence.ts"))};`,
    'const repoDir = process.env.TEST_REPO_DIR!;',
    'const stateRoot = process.env.GSTACK_STATE_ROOT!;',
    'const proj = path.join(stateRoot, "projects");',
    'const files = fs.existsSync(proj) ? fs.readdirSync(proj).flatMap(slug => fs.readdirSync(path.join(proj, slug)).filter(f => f.endsWith("-reviews.jsonl")).map(f => path.join(proj, slug, f))) : [];',
    'const rows = files.flatMap(f => fs.readFileSync(f, "utf8").trim().split(String.fromCharCode(10)).filter(Boolean).map(l => JSON.parse(l)));',
    'const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8", timeout: 10_000 }).stdout.trim();',
    'const tree = spawnSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: repoDir, encoding: "utf8", timeout: 10_000 }).stdout.trim();',
    'const lastRow = rows.at(-1);',
    'const direct = lastRow ? resolveAuthoritativeRowFindings(lastRow, stateRoot, repoDir) : null;',
    'const summary = readBranchRoundSummary(repoDir, process.env, { base: "main" });',
    'const freshness = lastRow ? reviewFreshness(lastRow, tree) : null;',
    'console.log(JSON.stringify({',
    '  pid: process.pid,',
    '  rowCount: rows.length,',
    '  directOk: direct ? direct.ok : null,',
    '  directReason: direct && !direct.ok ? direct.reason : null,',
    '  directFindings: direct && direct.ok ? direct.findings.length : 0,',
    '  evidenceValid: summary?.evidence.valid ?? null,',
    '  evidenceReason: summary?.evidence.reason ?? null,',
    '  freshnessStatus: freshness?.status ?? null,',
    '  headMatchesRow: lastRow ? String(lastRow.commit_full || "").toLowerCase() === head.toLowerCase() : null,',
    '}));',
  ].join("\n");

  const r = spawnSync("bun", [...bunIsolationArgs(), "-e", script], {
    cwd: repoDir,
    env: { ...env, TEST_REPO_DIR: repoDir },
    encoding: "utf8",
    timeout: 20_000,
  });
  if (r.status !== 0) {
    throw new Error(`fresh ship read exited ${r.status}: ${r.stderr}\n${r.stdout}`);
  }
  return JSON.parse(r.stdout.trim()) as FreshShipReadResult;
}

function makeFixture(name: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gstack-shared-roots-")));
  const tmpDir = path.join(root, "tmp");
  const homeDir = path.join(root, "home");
  const repoDir = path.join(root, "repo");
  const outsideDir = path.join(root, "outside");
  const capyWorkDir = path.join(homeDir, ".capy", "work");
  const stateRoot = path.join(capyWorkDir, "isolated-bundle", "state");
  const stateRunDir = path.join(stateRoot, "ship-runs", "ship-96", "p2");
  const siblingWorkDir = path.join(capyWorkDir, "ship-96", "p2");

  for (const dir of [tmpDir, homeDir, repoDir, outsideDir, stateRoot, stateRunDir, siblingWorkDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_HOME: stateRoot,
    GSTACK_SESSION_KIND: "unattended",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };

  git(repoDir, ["init", "-b", "main"], env);
  git(repoDir, ["config", "user.name", "Test User"], env);
  git(repoDir, ["config", "user.email", "test@example.com"], env);
  fs.writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1;\n");
  git(repoDir, ["add", "."], env);
  git(repoDir, ["commit", "-m", "init"], env);
  git(repoDir, ["checkout", "-b", `feat/${name}`], env);
  fs.writeFileSync(path.join(repoDir, "a.ts"), "export const a = 2;\n");
  git(repoDir, ["add", "."], env);
  git(repoDir, ["commit", "-m", "change"], env);

  const runRevLog = (args: string[]) =>
    spawnSync(REVLOG, args, { cwd: repoDir, env, encoding: "utf8", timeout: 15_000 });

  const startsFiles = (): string[] => {
    const proj = path.join(stateRoot, "projects");
    if (!fs.existsSync(proj)) return [];
    return fs.readdirSync(proj).flatMap((slug) => {
      const dir = path.join(proj, slug, ".review-starts");
      return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    });
  };

  return {
    root,
    tmpDir,
    homeDir,
    repoDir,
    outsideDir,
    capyWorkDir,
    stateRoot,
    stateRunDir,
    siblingWorkDir,
    env,
    runRevLog,
    startsFiles,
    git: (args: string[]) => git(repoDir, args, env),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

const CLEAN_PAYLOAD = JSON.stringify({
  skill: "review",
  via: "ship",
  pass: 1,
  review_scope: "frozen",
  completed: true,
  converged: true,
});

const OPEN_PAYLOAD = JSON.stringify({
  skill: "review",
  via: "ship",
  pass: 1,
  review_scope: "frozen",
  completed: true,
  converged: false,
});

const CRITICAL_FINDING_LINE = JSON.stringify({
  id: "p2/specialist#1",
  ledger_id: "p2/specialist#1",
  severity: "Critical",
  path: "a.ts",
  line: 1,
  summary: "unhandled null branch",
  disposition: "open",
  action: "open",
  blocking: true,
}) + "\n";

describe("shared write/read findings_file containment contract", () => {
  test("unit contract: validateAuthoritativeFindingsPath, deriveFromFindings, and resolveAuthoritativeRowFindings enforce identical roots without broadening to ~/.capy/work", () => {
    const fx = makeFixture("unit-parity");
    try {
      const inState = path.join(fx.stateRunDir, "log-findings.jsonl");
      const inSiblingCapy = path.join(fx.siblingWorkDir, "log-findings.jsonl");
      const outsideFile = path.join(fx.outsideDir, "escaped.jsonl");
      const dirEscape = path.join(fx.stateRunDir, "escape-dir");
      const fileLink = path.join(fx.stateRunDir, "link.jsonl");
      fs.writeFileSync(inState, "", "utf8");
      fs.writeFileSync(inSiblingCapy, "", "utf8");
      fs.writeFileSync(outsideFile, "", "utf8");
      fs.symlinkSync(fx.outsideDir, dirEscape, "dir");
      fs.symlinkSync(outsideFile, fileLink, "file");

      const envSubset = {
        HOME: fx.homeDir,
        USERPROFILE: fx.homeDir,
        TMPDIR: fx.tmpDir,
        TMP: fx.tmpDir,
        TEMP: fx.tmpDir,
        GSTACK_STATE_ROOT: fx.stateRoot,
        GSTACK_HOME: fx.stateRoot,
      };

      withEnv(envSubset, () => {
        expect(validateAuthoritativeFindingsPath(inState, fx.stateRoot, fx.repoDir).ok).toBe(true);
        const derived = deriveFromFindings({ skill: "review" }, inState, "unattended", {
          stateRoot: fx.stateRoot,
          cwd: fx.repoDir,
        });
        expect(resolveAuthoritativeRowFindings(derived, fx.stateRoot, fx.repoDir)).toEqual({ ok: true, findings: [] });

        const traversal = [fx.stateRunDir, "..", "..", "..", "..", "ship-96", "p2", "log-findings.jsonl"].join(path.sep);
        const relOutside = path.relative(fx.repoDir, outsideFile);
        const relToState = path.relative(fx.repoDir, inState);
        const viaDirEscape = path.join(dirEscape, "escaped.jsonl");
        const oversizeFile = path.join(fx.stateRunDir, "oversize.jsonl");
        fs.writeFileSync(oversizeFile, "", "utf8");
        fs.truncateSync(oversizeFile, MAX_AUTHORITATIVE_FINDINGS_FILE_BYTES + 1);

        // Relative CLI path resolving into stateRoot is persisted as absolute and readable at convergence
        const derivedFromRel = deriveFromFindings({ skill: "review" }, relToState, "unattended", {
          stateRoot: fx.stateRoot,
          cwd: fx.repoDir,
        });
        expect(derivedFromRel.findings_file).toBe(inState);
        expect(resolveAuthoritativeRowFindings(derivedFromRel, fx.stateRoot, fx.repoDir)).toEqual({ ok: true, findings: [] });
        // Raw relative findings_file stored directly in a log row still stays restricted to cwd at read time
        expect(
          resolveAuthoritativeRowFindings(
            { status: "clean", status_source: "derived", findings_file: relToState },
            fx.stateRoot,
            fx.repoDir,
          ),
        ).toEqual({ ok: false, reason: "findings_file_escapes_roots" });

        for (const [label, candidate, expectedReason] of [
          ["sibling ~/.capy/work", inSiblingCapy, "findings_file_escapes_roots"],
          ["outside file", outsideFile, "findings_file_escapes_roots"],
          [".. traversal out of stateRoot", traversal, "findings_file_escapes_roots"],
          ["relative path escaping all allowed roots", relOutside, "findings_file_escapes_roots"],
          ["directory symlink escaping stateRoot", viaDirEscape, "findings_file_escapes_roots"],
          ["direct file symlink inside stateRoot", fileLink, "findings_file_symlink_or_oversize"],
          ["directory path inside stateRoot", fx.stateRunDir, "findings_file_symlink_or_oversize"],
          ["oversize file >8 MiB inside stateRoot", oversizeFile, "findings_file_symlink_or_oversize"],
        ] as const) {
          expect(validateAuthoritativeFindingsPath(candidate, fx.stateRoot, fx.repoDir), label).toMatchObject({
            ok: false,
            reason: expectedReason,
          });
          let caught: unknown;
          try {
            deriveFromFindings({ skill: "review" }, candidate, "unattended", {
              stateRoot: fx.stateRoot,
              cwd: fx.repoDir,
            });
          } catch (e) {
            caught = e;
          }
          expect(caught, label).toBeInstanceOf(ReviewLogError);
          expect((caught as ReviewLogError).code, label).toBe("ARTIFACT_PATH_ESCAPE");
          expect((caught as ReviewLogError).message, label).toContain(path.join(fx.stateRoot, "review-runs"));
          expect(
            resolveAuthoritativeRowFindings(
              { status: "clean", status_source: "derived", findings_file: candidate },
              fx.stateRoot,
              fx.repoDir,
            ),
            label,
          ).toEqual({ ok: false, reason: expectedReason });
        }

        // bindReview refuses out-of-root path before consuming the start token
        const startsDir = path.join(fx.stateRoot, "projects", "demo", ".review-starts");
        fs.mkdirSync(startsDir, { recursive: true });
        const token = "11111111-2222-3333-4444-555555555555";
        fs.writeFileSync(
          path.join(startsDir, `${token}.json`),
          JSON.stringify({ skill: "review", repo: fx.repoDir, branch: "feat/unit-parity", wtree: "a".repeat(64), started_at: "t" }),
        );
        const bindEnv = {
          ...fx.env,
          GSTACK_REVIEW_DIR: path.join(fx.stateRoot, "projects", "demo"),
          GSTACK_REVIEW_STATE_ROOT: fx.stateRoot,
          GSTACK_REVIEW_REPO: fx.repoDir,
          GSTACK_REVIEW_BRANCH: "feat/unit-parity",
          GSTACK_STAMP_WTREE: "a".repeat(64),
        };
        expect(() => bindReview({ skill: "review", completed: true, converged: true }, token, bindEnv, inSiblingCapy)).toThrow(ReviewLogError);
        expect(fs.existsSync(path.join(startsDir, `${token}.json`))).toBe(true);
      });
    } finally {
      fx.cleanup();
    }
  });

  test("fresh-process finish -> resume -> ship matrix: clean, blocking critical, tampered, missing, stale revision, and early out-of-root recovery", () => {
    // (a) Clean pass (0 open findings) under GSTACK_STATE_ROOT/ship-runs survives a fresh process
    {
      const fx = makeFixture("clean");
      try {
        const file = path.join(fx.stateRunDir, "log-findings.jsonl");
        fs.writeFileSync(file, "", "utf8");
        const token = fx.runRevLog(["--start", "review"]).stdout.trim();
        const fin = fx.runRevLog(["--finish", token, "--findings", file, CLEAN_PAYLOAD]);
        expect(fin.status, fin.stderr).toBe(0);
        const ship = runFreshShipRead(fx.repoDir, fx.env);
        expect(ship.pid).not.toBe(process.pid);
        expect(ship.directOk).toBe(true);
        expect(ship.directFindings).toBe(0);
        expect(ship.evidenceValid).toBe(true);
        expect(ship.freshnessStatus).toBe("CURRENT");
        expect(ship.headMatchesRow).toBe(true);
      } finally {
        fx.cleanup();
      }
    }

    // (b) Blocking pass (1 open critical) preserves the blocker across fresh process boundaries
    {
      const fx = makeFixture("blocking");
      try {
        const file = path.join(fx.stateRunDir, "log-findings.jsonl");
        fs.writeFileSync(file, CRITICAL_FINDING_LINE, "utf8");
        const token = fx.runRevLog(["--start", "review"]).stdout.trim();
        const fin = fx.runRevLog(["--finish", token, "--findings", file, OPEN_PAYLOAD]);
        expect(fin.status, fin.stderr).toBe(0);
        const ship = runFreshShipRead(fx.repoDir, fx.env);
        expect(ship.pid).not.toBe(process.pid);
        expect(ship.directOk).toBe(true);
        expect(ship.directFindings).toBe(1);
        expect(ship.evidenceValid).toBe(false);
        expect(ship.evidenceReason).toContain("p2/specialist#1");
        expect(ship.freshnessStatus).toBe("UNVERIFIED");
      } finally {
        fx.cleanup();
      }
    }

    // (c) Changed/tampered findings file after --finish fails closed in fresh process
    {
      const fx = makeFixture("tampered");
      try {
        const file = path.join(fx.stateRunDir, "log-findings.jsonl");
        fs.writeFileSync(file, CRITICAL_FINDING_LINE, "utf8");
        const token = fx.runRevLog(["--start", "review"]).stdout.trim();
        const fin = fx.runRevLog(["--finish", token, "--findings", file, OPEN_PAYLOAD]);
        expect(fin.status, fin.stderr).toBe(0);
        fs.writeFileSync(file, "", "utf8");
        const ship = runFreshShipRead(fx.repoDir, fx.env);
        expect(ship.directOk).toBe(false);
        expect(ship.directReason).toBe("findings_file_digest_mismatch");
        expect(ship.evidenceValid).toBe(false);
      } finally {
        fx.cleanup();
      }
    }

    // (d) Missing/deleted findings file after --finish fails closed in fresh process
    {
      const fx = makeFixture("missing");
      try {
        const file = path.join(fx.stateRunDir, "log-findings.jsonl");
        fs.writeFileSync(file, "", "utf8");
        const token = fx.runRevLog(["--start", "review"]).stdout.trim();
        const fin = fx.runRevLog(["--finish", token, "--findings", file, CLEAN_PAYLOAD]);
        expect(fin.status, fin.stderr).toBe(0);
        fs.unlinkSync(file);
        const ship = runFreshShipRead(fx.repoDir, fx.env);
        expect(ship.directOk).toBe(false);
        expect(ship.directReason).toBe("findings_file_unreadable");
        expect(ship.evidenceValid).toBe(false);
      } finally {
        fx.cleanup();
      }
    }

    // (e) Stale revision / mismatched head/tree after --finish fails closed in fresh process
    {
      const fx = makeFixture("stale");
      try {
        const file = path.join(fx.stateRunDir, "log-findings.jsonl");
        fs.writeFileSync(file, "", "utf8");
        const token = fx.runRevLog(["--start", "review"]).stdout.trim();
        const fin = fx.runRevLog(["--finish", token, "--findings", file, CLEAN_PAYLOAD]);
        expect(fin.status, fin.stderr).toBe(0);
        fs.writeFileSync(path.join(fx.repoDir, "a.ts"), "export const a = 3;\n");
        fx.git(["add", "."]);
        fx.git(["commit", "-m", "post-review edit"]);
        const ship = runFreshShipRead(fx.repoDir, fx.env);
        expect(ship.evidenceValid).toBe(false);
        expect(ship.freshnessStatus).toBe("STALE");
        expect(ship.headMatchesRow).toBe(false);
      } finally {
        fx.cleanup();
      }
    }

    // (f) Out-of-root sibling ~/.capy/work/ship-* rejected early at --finish with token preserved; copying directly into the --start-provisioned dir (no manual mkdir) finishes cleanly without re-review
    {
      const fx = makeFixture("early-reject-recover");
      try {
        const siblingFile = path.join(fx.siblingWorkDir, "log-findings.jsonl");
        fs.writeFileSync(siblingFile, "", "utf8");
        const token = fx.runRevLog(["--start", "review"]).stdout.trim();
        const provisionedDir = reviewFindingsDirForToken(fx.stateRoot, token);
        expect(fs.statSync(provisionedDir).isDirectory()).toBe(true);

        const rejected = fx.runRevLog(["--finish", token, "--findings", siblingFile, CLEAN_PAYLOAD]);
        expect(rejected.status).toBe(1);
        expect(rejected.stderr).toContain("(ARTIFACT_PATH_ESCAPE)");
        expect(rejected.stderr).toContain("findings_file_escapes_roots");
        expect(rejected.stderr).toContain(provisionedDir);
        expect(fx.startsFiles()).toEqual([`${token}.json`]);

        // Recover with the SAME token and zero manual mkdir by copying straight into provisionedDir
        const recoveredFile = path.join(provisionedDir, "log-findings.jsonl");
        fs.copyFileSync(siblingFile, recoveredFile);
        const retry = fx.runRevLog(["--finish", token, "--findings", recoveredFile, CLEAN_PAYLOAD]);
        expect(retry.status, retry.stderr).toBe(0);
        expect(fx.startsFiles()).toEqual([]);

        const ship = runFreshShipRead(fx.repoDir, fx.env);
        expect(ship.pid).not.toBe(process.pid);
        expect(ship.rowCount).toBe(1);
        expect(ship.directOk).toBe(true);
        expect(ship.evidenceValid).toBe(true);
        expect(ship.freshnessStatus).toBe("CURRENT");
      } finally {
        fx.cleanup();
      }
    }
  }, 60_000);

  test("--start automatically provisions <GSTACK_STATE_ROOT>/review-runs/<token> without manual mkdir and preserves bare-UUID stdout across clean and blocking fresh-process runs", () => {
    // Clean pass (0 open) using only the --start-provisioned directory (zero manual mkdir)
    {
      const fx = makeFixture("auto-provision-clean");
      try {
        const startRes = fx.runRevLog(["--start", "review"]);
        expect(startRes.status, startRes.stderr).toBe(0);
        const token = startRes.stdout.trim();
        expect(token).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

        const autoDir = reviewFindingsDirForToken(fx.stateRoot, token);
        expect(fs.lstatSync(autoDir).isDirectory()).toBe(true);
        expect(fs.lstatSync(autoDir).isSymbolicLink()).toBe(false);

        const findingsFile = path.join(autoDir, "log-findings.jsonl");
        fs.writeFileSync(findingsFile, "", "utf8");
        const fin = fx.runRevLog(["--finish", token, "--findings", findingsFile, CLEAN_PAYLOAD]);
        expect(fin.status, fin.stderr).toBe(0);

        const ship = runFreshShipRead(fx.repoDir, fx.env);
        expect(ship.pid).not.toBe(process.pid);
        expect(ship.directOk).toBe(true);
        expect(ship.directFindings).toBe(0);
        expect(ship.evidenceValid).toBe(true);
        expect(ship.freshnessStatus).toBe("CURRENT");
      } finally {
        fx.cleanup();
      }
    }

    // Blocking pass (1 open Critical) using only the --start-provisioned directory (zero manual mkdir)
    {
      const fx = makeFixture("auto-provision-blocking");
      try {
        const startRes = fx.runRevLog(["--start", "review"]);
        expect(startRes.status, startRes.stderr).toBe(0);
        const token = startRes.stdout.trim();
        expect(token).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

        const autoDir = reviewFindingsDirForToken(fx.stateRoot, token);
        expect(fs.lstatSync(autoDir).isDirectory()).toBe(true);

        const findingsFile = path.join(autoDir, "log-findings.jsonl");
        fs.writeFileSync(findingsFile, CRITICAL_FINDING_LINE, "utf8");
        const fin = fx.runRevLog(["--finish", token, "--findings", findingsFile, OPEN_PAYLOAD]);
        expect(fin.status, fin.stderr).toBe(0);

        const ship = runFreshShipRead(fx.repoDir, fx.env);
        expect(ship.pid).not.toBe(process.pid);
        expect(ship.directOk).toBe(true);
        expect(ship.directFindings).toBe(1);
        expect(ship.evidenceValid).toBe(false);
        expect(ship.evidenceReason).toContain("p2/specialist#1");
        expect(ship.freshnessStatus).toBe("UNVERIFIED");
      } finally {
        fx.cleanup();
      }
    }
  }, 60_000);

  test("subdirectory CLI invocation resolves relative --findings against cwd while checking containment against checkout root", () => {
    const fx = makeFixture("subdir-rel");
    try {
      const subDir = path.join(fx.repoDir, "src");
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(fx.repoDir, ".gitignore"), "findings.jsonl\n", "utf8");
      fx.git(["add", ".gitignore"]);
      fx.git(["commit", "-m", "ignore local findings"]);
      const repoFindings = path.join(fx.repoDir, "findings.jsonl");
      fs.writeFileSync(repoFindings, "", "utf8");
      const escapedTarget = path.join(fx.root, "outside-repo.jsonl");
      fs.writeFileSync(escapedTarget, "", "utf8");

      const runFromSubdir = (args: string[]) =>
        spawnSync(REVLOG, args, { cwd: subDir, env: fx.env, encoding: "utf8", timeout: 15_000 });

      const token = runFromSubdir(["--start", "review"]).stdout.trim();
      // Relative path escaping the checkout root must fail closed and keep the start token
      const escaped = runFromSubdir(["--finish", token, "--findings", "../../outside-repo.jsonl", CLEAN_PAYLOAD]);
      expect(escaped.status).toBe(1);
      expect(escaped.stderr).toContain("(ARTIFACT_PATH_ESCAPE)");
      expect(fx.startsFiles()).toEqual([`${token}.json`]);

      // Relative path ../findings.jsonl stays inside the checkout root and survives fresh-process read
      const ok = runFromSubdir(["--finish", token, "--findings", "../findings.jsonl", CLEAN_PAYLOAD]);
      expect(ok.status, ok.stderr).toBe(0);
      expect(fx.startsFiles()).toEqual([]);

      // Fresh-process ship read succeeds from BOTH repo root AND the subdirectory
      for (const readCwd of [fx.repoDir, subDir]) {
        const ship = runFreshShipRead(readCwd, fx.env);
        expect(ship.directOk).toBe(true);
        expect(ship.evidenceValid).toBe(true);
        expect(ship.freshnessStatus).toBe("CURRENT");
      }

      // /ship ARTIFACT_PATH_ESCAPE error guides callers to keep --run inside GSTACK_STATE_ROOT
      let shipErr = "";
      withEnv({ TMPDIR: fx.tmpDir, TMP: fx.tmpDir, TEMP: fx.tmpDir }, () => {
        try {
          deriveFromFindings({ skill: "review", via: "ship" }, escapedTarget, "unattended", {
            stateRoot: fx.stateRoot,
            cwd: fx.repoDir,
            token,
          });
        } catch (e: any) {
          shipErr = e.message;
        }
      });
      expect(shipErr).toContain("(ARTIFACT_PATH_ESCAPE)");
      expect(shipErr).toContain("keep the entire --run directory under");
    } finally {
      fx.cleanup();
    }
  });

  test("--start refuses to provision through a symlinked review-runs parent and skips provisioning when GSTACK_REVIEW_DIR is outside provisionRoot", () => {
    const fx = makeFixture("symlink-runs-parent");
    try {
      fs.symlinkSync(fx.outsideDir, path.join(fx.stateRoot, "review-runs"), "dir");
      const res = fx.runRevLog(["--start", "review"]);
      expect(res.status, res.stderr).toBe(0);
      const token = res.stdout.trim();
      expect(token).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      expect(fs.existsSync(path.join(fx.outsideDir, token))).toBe(false);

      // Direct captureReviewStart with GSTACK_REVIEW_DIR outside provisionRoot must not create review-runs/<token>
      const isolatedState = path.join(fx.root, "isolated-state");
      fs.mkdirSync(isolatedState, { recursive: true });
      const tokenOutside = captureReviewStart("review", {
        HOME: fx.homeDir,
        GSTACK_REVIEW_STATE_ROOT: isolatedState,
        GSTACK_REVIEW_DIR: fx.outsideDir,
        GSTACK_REVIEW_REPO: fx.repoDir,
        GSTACK_REVIEW_BRANCH: "feat/isolated",
        GSTACK_STAMP_WTREE: "a".repeat(64),
      });
      expect(fs.existsSync(reviewFindingsDirForToken(isolatedState, tokenOutside))).toBe(false);
    } finally {
      fx.cleanup();
    }
  });
});
