/**
 * Deterministic unit, adversarial, dogfood, and --no-install isolated smoke
 * tests for bin/gstack-prose-bill and lib/agent-prose-bill*.ts.
 *
 * Every test builds isolated temp fixtures outside the checkout and never
 * mutates the live repository. POSIX-only symlink/FIFO checks are gated on
 * non-win32 so the suite runs cleanly cross-platform.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bunIsolationArgs } from "../lib/bun-isolation";
import { estimateTokens } from "../lib/context-bill";
import { classifyAgentFile } from "../lib/agent-prose-bill-checks";
import {
  buildProseBill,
  ProseBillError,
  ProseBillUsageError,
  renderProseBillMarkdown,
  renderProseBillText,
} from "../lib/agent-prose-bill";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const BIN_PATH = path.join(REPO_ROOT, "bin", "gstack-prose-bill");
const IS_WIN = process.platform === "win32";

const tempDirs: string[] = [];

function makeTempDir(prefix = "gstack-prose-bill-"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): string {
  const abs = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return abs;
}

function runCli(args: string[], opts: { cwd?: string; bin?: string } = {}) {
  return spawnSync(process.execPath, [...bunIsolationArgs(), opts.bin ?? BIN_PATH, ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function gitCmd(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 15_000,
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  }
  return r.stdout ?? "";
}

function initGitFixture(dir: string): void {
  gitCmd(dir, ["init", "-q"]);
  gitCmd(dir, ["config", "user.name", "Test Bot"]);
  gitCmd(dir, ["config", "user.email", "test@example.com"]);
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("tier classification and billing metrics", () => {
  test("classifies always-on, scoped, and on-demand files and skips templates/node_modules/fixtures", () => {
    const repo = makeTempDir();
    writeFile(repo, "AGENTS.md", "# Project\nAlways run tests before merging.\n");
    writeFile(repo, "CLAUDE.md", "# Claude notes\nPrefer small focused diffs.\n");
    writeFile(repo, "GEMINI.md", "# Gemini notes\nKeep outputs structured.\n");
    writeFile(repo, ".cursorrules", "Use strict TypeScript.\n");
    writeFile(repo, ".github/copilot-instructions.md", "Follow repository lint rules.\n");
    writeFile(
      repo,
      ".cursor/rules/always.mdc",
      "---\nalwaysApply: true # inline comment\ndescription: Global style\n---\nNever disable strict mode.\n",
    );
    writeFile(
      repo,
      ".cursor/rules/react.mdc",
      "---\nglobs: src/**/*.tsx\nalwaysApply: false\n---\nPrefer function components.\n",
    );
    writeFile(
      repo,
      ".claude/rules/testing.md",
      "---\npaths:\n  - \"test/**\"\n---\nKeep tests deterministic.\n",
    );
    writeFile(repo, ".claude/rules/global.md", "Always sanitize error logs.\n");
    writeFile(repo, "packages/api/AGENTS.md", "Validate every HTTP payload.\n");
    writeFile(repo, "skills/deploy/SKILL.md", "# Deploy skill\nRun smoke checks.\n");
    writeFile(repo, "skills/deploy/SKILL.md.tmpl", "# Template should not be double-billed\n");
    writeFile(repo, ".agents/skills/lint/SKILL.md", "# Lint skill\n");
    writeFile(repo, ".claude/skills/release/SKILL.md", "# Release skill\n");
    writeFile(repo, ".codex/skills/sync/SKILL.md", "# Sync skill\n");
    writeFile(repo, "node_modules/some-pkg/CLAUDE.md", "# Must be ignored\n");
    writeFile(repo, "test/fixtures/sample/AGENTS.md", "# Must be ignored\n");
    writeFile(repo, "packages/app/test/fixtures/AGENTS.md", "# Nested fixture must be ignored\n");
    writeFile(repo, "notes/copilot-instructions.md", "# Non-.github copilot file must be ignored\n");

    const report = buildProseBill({ repo });
    const byPath = new Map(report.files.map((f) => [f.path, f]));

    expect(byPath.get("AGENTS.md")?.tier).toBe("always-on");
    expect(byPath.get("CLAUDE.md")?.tier).toBe("always-on");
    expect(byPath.get("GEMINI.md")?.tier).toBe("always-on");
    expect(byPath.get(".cursorrules")?.tier).toBe("always-on");
    expect(byPath.get(".github/copilot-instructions.md")?.tier).toBe("always-on");
    expect(byPath.get(".cursor/rules/always.mdc")?.tier).toBe("always-on");
    expect(byPath.get(".claude/rules/global.md")?.tier).toBe("always-on");
    expect(byPath.get(".cursor/rules/react.mdc")?.tier).toBe("scoped");
    expect(byPath.get(".claude/rules/testing.md")?.tier).toBe("scoped");
    expect(byPath.get("packages/api/AGENTS.md")?.tier).toBe("scoped");
    expect(byPath.get("skills/deploy/SKILL.md")?.tier).toBe("on-demand");
    expect(byPath.get(".agents/skills/lint/SKILL.md")?.tier).toBe("on-demand");
    expect(byPath.get(".claude/skills/release/SKILL.md")?.tier).toBe("on-demand");
    expect(byPath.get(".codex/skills/sync/SKILL.md")?.tier).toBe("on-demand");

    // Templates, node_modules, nested fixtures, and non-.github copilot files must be excluded
    expect(byPath.has("skills/deploy/SKILL.md.tmpl")).toBe(false);
    expect(byPath.has("node_modules/some-pkg/CLAUDE.md")).toBe(false);
    expect(byPath.has("test/fixtures/sample/AGENTS.md")).toBe(false);
    expect(byPath.has("packages/app/test/fixtures/AGENTS.md")).toBe(false);
    expect(byPath.has("notes/copilot-instructions.md")).toBe(false);

    // On-demand skills are explicitly marked exempt from single-task ablation
    expect(byPath.get("skills/deploy/SKILL.md")?.exemptFromSingleTaskAblation).toBe(true);
    expect(byPath.get("AGENTS.md")?.exemptFromSingleTaskAblation).toBe(false);
    expect(byPath.get(".cursor/rules/react.mdc")?.exemptFromSingleTaskAblation).toBe(false);

    // Exact byte, line, token, and re-read accounting
    const agents = byPath.get("AGENTS.md")!;
    const expectedBytes = Buffer.byteLength("# Project\nAlways run tests before merging.\n", "utf8");
    expect(agents.bytes).toBe(expectedBytes);
    expect(agents.lines).toBe(2);
    expect(agents.tokens).toBe(estimateTokens(expectedBytes));
    expect(agents.reRead10).toBe(agents.tokens * 10);
    expect(agents.reRead25).toBe(agents.tokens * 25);

    expect(report.tiers["always-on"].files).toBe(7);
    expect(report.tiers.scoped.files).toBe(3);
    expect(report.tiers["on-demand"].files).toBe(4);
    expect(report.tiers["reference-doc"].files).toBe(0);
    expect(report.totals.files).toBe(14);
    expect(report.totals.tokens).toBe(
      report.tiers["always-on"].tokens + report.tiers.scoped.tokens + report.tiers["on-demand"].tokens,
    );
  });

  test("--include-docs adds docs/adr/**, docs/architecture/**, and root-linked specs as reference-doc", () => {
    const repo = makeTempDir();
    writeFile(
      repo,
      "AGENTS.md",
      "# Rules\nSee [Auth Spec](docs/specs/auth.md#tokens) and @docs/runbook.md and [Claude](CLAUDE.md).\n",
    );
    writeFile(repo, "CLAUDE.md", "# Claude\n");
    writeFile(repo, "docs/adr/001-storage.md", "# ADR 001\nUse Postgres for durable state.\n");
    writeFile(repo, "docs/architecture/overview.md", "# Architecture\nStateless workers.\n");
    writeFile(repo, "docs/specs/auth.md", "# Auth Spec\nShort-lived signed JWTs.\n");
    writeFile(repo, "docs/runbook.md", "# Runbook\nCheck health endpoint first.\n");
    writeFile(repo, "docs/unlinked.md", "# Unlinked\nShould not be billed.\n");

    const withoutDocs = buildProseBill({ repo, includeDocs: false });
    expect(withoutDocs.tiers["reference-doc"].files).toBe(0);

    const withDocs = buildProseBill({ repo, includeDocs: true });
    const refPaths = withDocs.files.filter((f) => f.tier === "reference-doc").map((f) => f.path);
    expect(refPaths).toEqual([
      "docs/adr/001-storage.md",
      "docs/architecture/overview.md",
      "docs/runbook.md",
      "docs/specs/auth.md",
    ]);
    // CLAUDE.md was already always-on and must not be duplicated into reference-doc
    expect(withDocs.files.filter((f) => f.path === "CLAUDE.md")).toHaveLength(1);
    expect(withDocs.files.some((f) => f.path === "docs/unlinked.md")).toBe(false);
  });
});

describe("static bloat detectors (positive and negative controls)", () => {
  test("DUPLICATE_HOST_PROSE flags copy-pasted host files and clears when distinct or symlinked", () => {
    const sharedBody = [
      "# Engineering conventions for this service",
      "- Always validate incoming payloads at the boundary before hitting storage.",
      "- Keep database migrations backwards-compatible with zero-downtime rollouts.",
      "- Run the focused unit test suite before pushing any branch to origin.",
      "- Never log bearer tokens, session cookies, or raw customer credentials.",
      "- Prefer explicit error codes over generic catch-all exception strings.",
    ].join("\n") + "\n";

    // Positive control: copy-pasted AGENTS.md and CLAUDE.md
    const dupRepo = makeTempDir();
    writeFile(dupRepo, "AGENTS.md", sharedBody);
    writeFile(dupRepo, "CLAUDE.md", sharedBody);
    const dupReport = buildProseBill({ repo: dupRepo });
    const dupFinding = dupReport.findings.find((f) => f.code === "DUPLICATE_HOST_PROSE");
    expect(dupFinding).toBeDefined();
    expect(dupFinding?.overlapPct).toBe(100);

    // Negative control: distinct files
    const distinctRepo = makeTempDir();
    writeFile(distinctRepo, "AGENTS.md", sharedBody);
    writeFile(
      distinctRepo,
      "CLAUDE.md",
      [
        "# Claude-specific workflow preferences",
        "- Format benchmark tables using raw millisecond percentiles only.",
        "- Verify generated API clients stay in sync with OpenAPI schemas.",
        "- Prefer streaming parsers when processing multi-gigabyte exports.",
        "- Keep shell helpers compatible with POSIX sh across Linux and macOS.",
        "- Document breaking wire changes in the upgrade migration notes.",
      ].join("\n") + "\n",
    );
    const distinctReport = buildProseBill({ repo: distinctRepo });
    expect(distinctReport.findings.filter((f) => f.code === "DUPLICATE_HOST_PROSE")).toEqual([]);

    // Negative control (POSIX): intra-repo symlink CLAUDE.md -> AGENTS.md deduplicates cleanly
    if (!IS_WIN) {
      const symRepo = makeTempDir();
      writeFile(symRepo, "AGENTS.md", sharedBody);
      fs.symlinkSync("AGENTS.md", path.join(symRepo, "CLAUDE.md"));
      const symReport = buildProseBill({ repo: symRepo });
      expect(symReport.findings.filter((f) => f.code === "DUPLICATE_HOST_PROSE")).toEqual([]);
      expect(symReport.findings.filter((f) => f.code === "SYMLINK_ESCAPE")).toEqual([]);
      const claudeEntry = symReport.files.find((f) => f.path === "CLAUDE.md");
      expect(claudeEntry?.symlinkTarget).toBe("AGENTS.md");
      expect(claudeEntry?.deduplicated).toBe(true);
      expect(symReport.tiers["always-on"].files).toBe(2);
      expect(symReport.tiers["always-on"].uniqueFiles).toBe(1);
      expect(symReport.tiers["always-on"].bytes).toBe(Buffer.byteLength(sharedBody, "utf8"));
    }
  });

  test("DUPLICATE_BLOCK flags a verbatim 5+ line block shared between root and scoped files", () => {
    const repo = makeTempDir();
    const repeatedBlock = [
      "- Every public API handler must validate request headers and body types up front.",
      "- Reject malformed JSON payloads with HTTP 400 and a machine-readable error code.",
      "- Propagate trace identifiers across downstream HTTP calls and background queues.",
      "- Keep retry backoff exponential with jitter and cap total attempts at three tries.",
      "- Emit structured metrics for latency histograms and upstream dependency failures.",
    ].join("\n");
    writeFile(repo, "AGENTS.md", `# Root\n\n${repeatedBlock}\n\n- Keep root guidance brief.\n`);
    writeFile(repo, "packages/web/AGENTS.md", `# Web package\n\n${repeatedBlock}\n\n- Use CSS modules for styling.\n`);

    const report = buildProseBill({ repo });
    const blockFinding = report.findings.find((f) => f.code === "DUPLICATE_BLOCK");
    expect(blockFinding).toBeDefined();
    expect(blockFinding?.wastedTokens).toBeGreaterThan(0);
  });

  test("TREE_DUMP flags >=5-line Unicode or ASCII trees and ignores short 3-line snippets", () => {
    const repo = makeTempDir();
    writeFile(
      repo,
      "AGENTS.md",
      [
        "# Layout",
        "```",
        "src/",
        "├── api/",
        "│   ├── auth.ts",
        "│   └── users.ts",
        "├── db/",
        "│   └── schema.ts",
        "└── index.ts",
        "```",
      ].join("\n") + "\n",
    );
    writeFile(
      repo,
      "CLAUDE.md",
      [
        "# Tiny example",
        "├── a.ts",
        "└── b.ts",
      ].join("\n") + "\n",
    );

    const report = buildProseBill({ repo });
    const treeFindings = report.findings.filter((f) => f.code === "TREE_DUMP");
    expect(treeFindings).toHaveLength(1);
    expect(treeFindings[0]?.file).toBe("AGENTS.md");
    expect(treeFindings[0]?.line).toBe(4);
    expect(treeFindings[0]?.endLine).toBe(9);
  });

  test("STALE_REPO_PATH flags missing paths while ignoring real paths, placeholders, URLs, and code fences", () => {
    const repo = makeTempDir();
    writeFile(repo, "src/auth.ts", "export const ok = true;\n");
    writeFile(repo, "scripts/resolvers/aside.ts", "export const a = 1;\n");
    writeFile(
      repo,
      "AGENTS.md",
      [
        "# Paths",
        "Real file: `src/auth.ts:12` and shorthand `resolvers/aside.ts`.",
        "Missing inline: `src/deleted-handler.ts`.",
        "Missing link: [Old guide](docs/removed-guide.md#intro).",
        "Placeholders to ignore: `foo/bar.ts`, `example/demo.ts`, `path/to/file.ts`, `src/<name>.ts`, `src/*.ts`.",
        "External URL to ignore: `https://example.com/src/missing.ts`.",
        "```diff",
        "- src/fake-in-fence.ts",
        "+ src/also-in-fence.ts",
        "```",
      ].join("\n") + "\n",
    );

    const report = buildProseBill({ repo });
    const stale = report.findings.filter((f) => f.code === "STALE_REPO_PATH");
    expect(stale.map((f) => f.stalePath)).toEqual(["src/deleted-handler.ts", "docs/removed-guide.md"]);
  });

  test("RESTATED_SCRIPTS flags always-on script catalogs and stays quiet on single mentions", () => {
    const pkg = JSON.stringify(
      {
        name: "demo",
        scripts: {
          build: "tsc -p tsconfig.json",
          test: "bun test",
          lint: "eslint src/",
          typecheck: "tsc --noEmit",
        },
      },
      null,
      2,
    );

    const noisyRepo = makeTempDir();
    writeFile(noisyRepo, "package.json", pkg);
    writeFile(
      noisyRepo,
      "AGENTS.md",
      "# Commands\n- `bun run build`\n- `bun run test`\n- `bun run lint`\n- `bun run typecheck`\n",
    );
    const noisy = buildProseBill({ repo: noisyRepo });
    const finding = noisy.findings.find((f) => f.code === "RESTATED_SCRIPTS");
    expect(finding).toBeDefined();
    expect(finding?.scripts).toEqual(["build", "lint", "test", "typecheck"]);

    const cleanRepo = makeTempDir();
    writeFile(cleanRepo, "package.json", pkg);
    writeFile(cleanRepo, "AGENTS.md", "# Notes\nRun `bun run test` before opening a PR.\n");
    const clean = buildProseBill({ repo: cleanRepo });
    expect(clean.findings.filter((f) => f.code === "RESTATED_SCRIPTS")).toEqual([]);
  });
});

describe("symlink and path-traversal confinement", () => {
  test("blocks root-linked path traversal outside repo root when --include-docs is set", () => {
    const parent = makeTempDir("gstack-prose-traversal-");
    const outsideSecret = writeFile(parent, "secret.md", "TOP_SECRET_OUTSIDE_REPO_CONTENT\n");
    const repo = path.join(parent, "repo");
    fs.mkdirSync(repo, { recursive: true });
    writeFile(repo, "AGENTS.md", "# Root\nSee [escape](../secret.md).\n");

    const report = buildProseBill({ repo, includeDocs: true });
    expect(report.files.some((f) => f.path.includes("secret.md"))).toBe(false);
    expect(report.findings.some((f) => f.code === "SYMLINK_ESCAPE")).toBe(true);
    expect(fs.existsSync(outsideSecret)).toBe(true);
  });

  test("blocks symlinks escaping repo root (file, directory, and root-linked doc) and handles loops", () => {
    if (IS_WIN) return;
    const parent = makeTempDir("gstack-prose-symlink-");
    const outsideDir = path.join(parent, "outside");
    const outsideFile = writeFile(outsideDir, "secret.md", "OUTSIDE_SECRET_PAYLOAD\n");
    writeFile(outsideDir, "rule.mdc", "---\nalwaysApply: true\n---\nOUTSIDE_RULE\n");

    const repo = path.join(parent, "repo");
    fs.mkdirSync(path.join(repo, ".cursor"), { recursive: true });
    fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
    writeFile(repo, "AGENTS.md", "# Root\nSee [linked](docs/escape-link.md).\n");
    fs.symlinkSync(outsideFile, path.join(repo, "CLAUDE.md"));
    fs.symlinkSync(outsideDir, path.join(repo, ".cursor", "rules"));
    fs.symlinkSync(outsideFile, path.join(repo, "docs", "escape-link.md"));
    fs.symlinkSync(repo, path.join(repo, "self-loop"));

    const report = buildProseBill({ repo, includeDocs: true });
    const escapes = report.findings.filter((f) => f.code === "SYMLINK_ESCAPE");
    expect(escapes.map((e) => e.file).sort()).toEqual([".cursor/rules", "CLAUDE.md", "docs/escape-link.md"]);
    expect(report.files.map((f) => f.path)).toEqual(["AGENTS.md"]);
  });

  test("skips special files (FIFO) without hanging", () => {
    if (IS_WIN) return;
    const repo = makeTempDir();
    writeFile(repo, "AGENTS.md", "# Safe\n");
    const fifoPath = path.join(repo, "CLAUDE.md");
    const mk = spawnSync("mkfifo", [fifoPath], { timeout: 5_000 });
    if (mk.status !== 0) return;

    const report = buildProseBill({ repo });
    expect(report.files.map((f) => f.path)).toEqual(["AGENTS.md"]);
    expect(report.warnings.some((w) => w.includes("FIFO"))).toBe(true);
  });
});

describe("budget ratchet and git --diff", () => {
  test("--budget gates always-on estimated tokens without failing on large on-demand skills", () => {
    const repo = makeTempDir();
    writeFile(repo, "AGENTS.md", "Keep diffs minimal.\n");
    writeFile(repo, "skills/big/SKILL.md", "x".repeat(4000) + "\n");

    const pass = runCli(["--repo", repo, "--budget", "50", "--json"]);
    expect(pass.status).toBe(0);
    const passJson = JSON.parse(pass.stdout);
    expect(passJson.ok).toBe(true);
    expect(passJson.budget.passed).toBe(true);
    expect(passJson.tiers["on-demand"].tokens).toBeGreaterThan(500);

    const fail = runCli(["--repo", repo, "--budget", "2", "--json"]);
    expect(fail.status).toBe(1);
    const failJson = JSON.parse(fail.stdout);
    expect(failJson.ok).toBe(false);
    expect(failJson.budget.passed).toBe(false);
    expect(failJson.budget.violations.length).toBeGreaterThan(0);

    const failBytes = runCli(["--repo", repo, "--budget-bytes", "5", "--json"]);
    expect(failBytes.status).toBe(1);
  });

  test("--diff computes accurate deltas against a git ref and rejects invalid or flag-like refs", () => {
    const repo = makeTempDir("gstack-prose-git-");
    initGitFixture(repo);
    writeFile(repo, "AGENTS.md", "# Root\nShort line.\n");
    writeFile(repo, "CLAUDE.md", "# Old Claude file\n");
    gitCmd(repo, ["add", "."]);
    gitCmd(repo, ["commit", "-q", "-m", "initial"]);

    // Modify AGENTS.md, remove CLAUDE.md, add scoped rule
    writeFile(repo, "AGENTS.md", "# Root\nShort line.\nAdded extra policy guidance here for agents.\n");
    fs.rmSync(path.join(repo, "CLAUDE.md"));
    writeFile(repo, ".cursor/rules/sql.mdc", "---\nglobs: **/*.sql\n---\nUse parameterized queries.\n");

    const report = buildProseBill({ repo, diffRef: "HEAD" });
    expect(report.diff).toBeDefined();
    expect(report.diff!.baseRef).toBe("HEAD");
    expect(report.diff!.baseSha).toMatch(/^[0-9a-f]{40}$/);

    const byPath = new Map(report.diff!.files.map((r) => [r.path, r]));
    expect(byPath.get("AGENTS.md")?.status).toBe("modified");
    expect(byPath.get("AGENTS.md")!.deltaBytes).toBeGreaterThan(0);
    expect(byPath.get("CLAUDE.md")?.status).toBe("removed");
    expect(byPath.get("CLAUDE.md")!.deltaBytes).toBeLessThan(0);
    expect(byPath.get(".cursor/rules/sql.mdc")?.status).toBe("added");
    expect(byPath.get(".cursor/rules/sql.mdc")!.deltaBytes).toBeGreaterThan(0);

    expect(() => buildProseBill({ repo, diffRef: "--upload-pack=evil" })).toThrow(ProseBillUsageError);
    expect(() => buildProseBill({ repo, diffRef: "nonexistent-branch-ref" })).toThrow(ProseBillError);

    const badRefCli = runCli(["--repo", repo, "--diff", "nonexistent-branch-ref"]);
    expect(badRefCli.status).toBe(1);
    expect(badRefCli.stderr).toContain("cannot resolve git ref");
  });

  test("--diff from a repository subdirectory accurately reads the base subtree", () => {
    const repo = makeTempDir("gstack-prose-subdir-");
    initGitFixture(repo);
    writeFile(repo, "sub/AGENTS.md", "# Subpackage\nOriginal rule.\n");
    writeFile(repo, "AGENTS.md", "# Monorepo root\n");
    gitCmd(repo, ["add", "."]);
    gitCmd(repo, ["commit", "-q", "-m", "initial"]);

    fs.appendFileSync(path.join(repo, "sub", "AGENTS.md"), "Added line.\n");
    const report = buildProseBill({ repo: path.join(repo, "sub"), diffRef: "HEAD" });
    expect(report.diff).toBeDefined();
    const row = report.diff!.files.find((f) => f.path === "AGENTS.md");
    expect(row?.status).toBe("modified");
    expect(row?.deltaBytes).toBe(Buffer.byteLength("Added line.\n", "utf8"));
    expect(report.diff!.tiers["always-on"].deltaFiles).toBe(0);
  });

  test("in-repo symlinked rules directory is billed by live walk, --budget, and git --diff", () => {
    if (IS_WIN) return;
    const repo = makeTempDir("gstack-prose-symdir-");
    initGitFixture(repo);
    writeFile(repo, "AGENTS.md", "# Root\nShort.\n");
    writeFile(
      repo,
      "agent-rules/global.mdc",
      "---\nalwaysApply: true\n---\n" + "Always enforce strict types across modules.\n".repeat(4),
    );
    writeFile(repo, "agent-rules/scoped.mdc", "---\npaths:\n  - \"src/**/*.ts\"\n---\nKeep handlers pure.\n");
    fs.mkdirSync(path.join(repo, ".claude"), { recursive: true });
    fs.symlinkSync("../agent-rules", path.join(repo, ".claude", "rules"));
    gitCmd(repo, ["add", "."]);
    gitCmd(repo, ["commit", "-q", "-m", "with symlinked rules dir"]);

    const report = buildProseBill({ repo, diffRef: "HEAD", budgetTokens: 20 });
    const paths = report.files.map((f) => f.path);
    expect(paths).toContain(".claude/rules/global.mdc");
    expect(paths).toContain(".claude/rules/scoped.mdc");
    expect(report.files.find((f) => f.path === ".claude/rules/global.mdc")?.tier).toBe("always-on");
    expect(report.files.find((f) => f.path === ".claude/rules/scoped.mdc")?.tier).toBe("scoped");
    expect(report.budget?.passed).toBe(false);
    expect(report.diff!.totals.deltaBytes).toBe(0);
    expect(report.diff!.totals.deltaFiles).toBe(0);
    expect(report.diff!.files).toEqual([]);
  });

  test("--diff warns when a billed local file is gitignored", () => {
    const repo = makeTempDir("gstack-prose-gitignore-");
    initGitFixture(repo);
    writeFile(repo, ".gitignore", "CLAUDE.local.md\n");
    writeFile(repo, "AGENTS.md", "# Root\n");
    gitCmd(repo, ["add", "."]);
    gitCmd(repo, ["commit", "-q", "-m", "initial"]);

    writeFile(repo, "CLAUDE.local.md", "# Personal local notes\n");
    const report = buildProseBill({ repo, diffRef: "HEAD" });
    expect(report.warnings.some((w) => w.includes("CLAUDE.local.md") && w.includes("gitignored"))).toBe(true);
  });
});

describe("CLI formats, usage errors, dogfood, and --no-install isolated smoke", () => {
  test("renders text and markdown reports and validates CLI flags cleanly", () => {
    const repo = makeTempDir();
    writeFile(repo, "AGENTS.md", "# Root\nKeep code clean.\n");

    const report = buildProseBill({ repo });
    expect(renderProseBillText(report)).toContain("Agent Prose Bill");
    expect(renderProseBillMarkdown(report)).toContain("| `always-on` |");

    expect(runCli(["--help"]).status).toBe(0);
    expect(runCli(["--unknown-flag"]).status).toBe(2);
    expect(runCli(["--repo", repo, "--json", "--markdown"]).status).toBe(2);
    expect(runCli(["--repo", path.join(repo, "does-not-exist")]).status).toBe(2);
    expect(runCli(["--repo", repo, "--budget", "-5"]).status).toBe(2);
    expect(runCli(["--repo", repo, "--markdown"]).stdout).toContain("## Agent Prose Bill");
  });

  test("dogfood: bills garrytan/gstack cleanly with zero symlink escapes or stale path false positives", () => {
    const res = runCli(["--repo", REPO_ROOT, "--json"]);
    expect(res.status).toBe(0);
    const report = JSON.parse(res.stdout);
    expect(report.schemaVersion).toBe(1);
    expect(report.ok).toBe(true);
    expect(report.tiers["always-on"].files).toBeGreaterThanOrEqual(2);
    expect(report.tiers["on-demand"].files).toBeGreaterThan(50);
    expect(report.files.some((f: { path: string }) => f.path === "AGENTS.md")).toBe(true);
    expect(report.files.some((f: { path: string }) => f.path === "CLAUDE.md")).toBe(true);
    expect(report.files.some((f: { path: string }) => f.path.includes("node_modules"))).toBe(false);
    expect(report.findings.filter((f: { code: string }) => f.code === "SYMLINK_ESCAPE")).toEqual([]);
    expect(report.findings.filter((f: { code: string }) => f.code === "STALE_REPO_PATH")).toEqual([]);
  });

  test("--no-install isolated smoke: runs from a standalone copy with zero node_modules", () => {
    const isolatedRoot = makeTempDir("gstack-prose-no-install-");
    const fixtureRepo = makeTempDir("gstack-prose-smoke-repo-");
    writeFile(fixtureRepo, "AGENTS.md", "# Smoke\nAlways keep binaries dependency-free.\n");
    writeFile(fixtureRepo, ".cursor/rules/style.mdc", "---\nglobs: *.ts\n---\nPrefer const.\n");
    writeFile(fixtureRepo, "skills/check/SKILL.md", "# Check skill\n");

    // Copy bin/gstack-prose-bill + lib/ only — NO package.json, NO node_modules
    fs.mkdirSync(path.join(isolatedRoot, "bin"), { recursive: true });
    fs.copyFileSync(BIN_PATH, path.join(isolatedRoot, "bin", "gstack-prose-bill"));
    fs.cpSync(path.join(REPO_ROOT, "lib"), path.join(isolatedRoot, "lib"), { recursive: true });
    expect(fs.existsSync(path.join(isolatedRoot, "node_modules"))).toBe(false);
    expect(fs.existsSync(path.join(isolatedRoot, "package.json"))).toBe(false);

    const isolatedBin = path.join(isolatedRoot, "bin", "gstack-prose-bill");
    const res = runCli(["--repo", fixtureRepo, "--json"], { cwd: isolatedRoot, bin: isolatedBin });
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.tiers["always-on"].files).toBe(1);
    expect(parsed.tiers.scoped.files).toBe(1);
    expect(parsed.tiers["on-demand"].files).toBe(1);
  });
});

describe("Step 11 security, truncation, and parity regressions", () => {
  test("--budget fails closed on truncated walk and over-2MB always-on file, and visits root files first", () => {
    const repo = makeTempDir("gstack-prose-trunc-");
    for (let i = 0; i < 40; i++) writeFile(repo, `apps/file-${i}.txt`, "x\n");
    writeFile(repo, "CLAUDE.md", "Root instructions always visited before subdirectories.\n");

    const trunc = buildProseBill({ repo, budgetTokens: 10_000, maxWalkEntries: 10 });
    expect(trunc.files.some((f) => f.path === "CLAUDE.md")).toBe(true);
    expect(trunc.truncated).toBe(true);
    expect(trunc.ok).toBe(false);
    expect(trunc.budget?.passed).toBe(false);
    expect(trunc.budget?.violations.some((v) => v.includes("scan incomplete"))).toBe(true);
    expect(renderProseBillText(trunc)).toContain("Warnings (");
    expect(renderProseBillMarkdown(trunc)).toContain("### Warnings (");

    const hugeRepo = makeTempDir("gstack-prose-huge-");
    writeFile(hugeRepo, "AGENTS.md", "a".repeat(2 * 1024 * 1024 + 64));
    const huge = buildProseBill({ repo: hugeRepo, budgetBytes: 0 });
    expect(huge.truncated).toBe(true);
    expect(huge.ok).toBe(false);
    expect(huge.budget?.passed).toBe(false);
  });

  test("symlink chain matches between live FS and git --diff", () => {
    if (IS_WIN) return;
    const repo = makeTempDir("gstack-prose-chain-");
    initGitFixture(repo);
    writeFile(repo, "docs/shared-agents.md", "# Shared\nKeep commits focused.\n");
    fs.symlinkSync("docs/shared-agents.md", path.join(repo, "AGENTS.md"));
    fs.symlinkSync("AGENTS.md", path.join(repo, "CLAUDE.md"));
    gitCmd(repo, ["add", "."]);
    gitCmd(repo, ["commit", "-q", "-m", "symlink chain"]);

    const report = buildProseBill({ repo, diffRef: "HEAD" });
    expect(report.files.some((f) => f.path === "CLAUDE.md")).toBe(true);
    expect(report.files.some((f) => f.path === "AGENTS.md")).toBe(true);
    expect(report.diff!.totals.deltaBytes).toBe(0);
    expect(report.diff!.files).toEqual([]);
  });

  test("nested Markdown links resolve relative to their document directory and flag bare missing files", () => {
    const repo = makeTempDir("gstack-prose-nested-links-");
    writeFile(repo, "docs/setup.md", "# Root setup\n");
    writeFile(
      repo,
      "packages/api/AGENTS.md",
      "# API\nSee [gone](gone.md) and [wrong](docs/setup.md) and [good](../../docs/setup.md).\n",
    );

    const report = buildProseBill({ repo });
    const stale = report.findings.filter((f) => f.code === "STALE_REPO_PATH").map((f) => f.stalePath);
    expect(stale).toEqual(["docs/setup.md", "gone.md"]);
  });

  test("--diff warns about gitignored CLAUDE.local.md even when a symlinked rules directory exists", () => {
    if (IS_WIN) return;
    const repo = makeTempDir("gstack-prose-gitignore-sym-");
    initGitFixture(repo);
    writeFile(repo, ".gitignore", "CLAUDE.local.md\n");
    writeFile(repo, "AGENTS.md", "# Root\n");
    writeFile(repo, "agent-rules/a.mdc", "---\nalwaysApply: true\n---\nRule.\n");
    fs.mkdirSync(path.join(repo, ".claude"), { recursive: true });
    fs.symlinkSync("../agent-rules", path.join(repo, ".claude", "rules"));
    gitCmd(repo, ["add", "."]);
    gitCmd(repo, ["commit", "-q", "-m", "initial"]);

    writeFile(repo, "CLAUDE.local.md", "# Local notes\n");
    const report = buildProseBill({ repo, diffRef: "HEAD" });
    expect(report.warnings.some((w) => w.includes("CLAUDE.local.md") && w.includes("gitignored"))).toBe(true);
  });

  test("CLI drains piped stdout >128 KiB without truncating --json output", () => {
    const repo = makeTempDir("gstack-prose-large-stdout-");
    for (let i = 0; i < 650; i++) {
      writeFile(
        repo,
        `.claude/skills/skill-${String(i).padStart(3, "0")}/SKILL.md`,
        `# Skill ${i}\nThis skill covers workflow ${i} with enough detail to stay distinct.\n`,
      );
    }
    const res = runCli(["--repo", repo, "--json"]);
    expect(res.status).toBe(0);
    expect(res.stdout.length).toBeGreaterThan(150_000);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.tiers["on-demand"].files).toBe(650);
  });

  test("--diff fails explicitly when a base git blob is missing (partial clone)", () => {
    const repo = makeTempDir("gstack-prose-missing-blob-");
    initGitFixture(repo);
    writeFile(repo, "AGENTS.md", "# Base version\nUnique historical blob content.\n");
    gitCmd(repo, ["add", "."]);
    gitCmd(repo, ["commit", "-q", "-m", "v1"]);
    const oid = gitCmd(repo, ["rev-parse", "HEAD:AGENTS.md"]).trim();

    writeFile(repo, "AGENTS.md", "# Updated version\nNew head content.\n");
    gitCmd(repo, ["add", "."]);
    gitCmd(repo, ["commit", "-q", "-m", "v2"]);

    // Remove the historical loose blob so git cat-file --batch-check prints '<oid> missing' with exit 0
    const objPath = path.join(repo, ".git", "objects", oid.slice(0, 2), oid.slice(2));
    fs.chmodSync(objPath, 0o644);
    fs.unlinkSync(objPath);

    expect(() => buildProseBill({ repo, diffRef: "HEAD~1" })).toThrow(/unavailable \(missing\)/);
  });

  test("--diff enforces aggregate base-byte cap and fails --budget closed when capped", () => {
    const repo = makeTempDir("gstack-prose-base-cap-");
    initGitFixture(repo);
    writeFile(repo, "AGENTS.md", "# Root\n" + "a".repeat(800) + "\n");
    writeFile(repo, "CLAUDE.md", "# Claude\n" + "b".repeat(800) + "\n");
    writeFile(repo, ".claude/rules/r1.md", "---\npaths:\n  - src/**\n---\n" + "c".repeat(800) + "\n");
    gitCmd(repo, ["add", "."]);
    gitCmd(repo, ["commit", "-q", "-m", "initial"]);

    const report = buildProseBill({ repo, diffRef: "HEAD", budgetTokens: 100_000, maxBaseReadBytes: 500 });
    expect(report.truncated).toBe(true);
    expect(report.ok).toBe(false);
    expect(report.budget?.passed).toBe(false);
    expect(report.warnings.some((w) => w.includes("[diff base] Git base scan reached 500 byte cap."))).toBe(true);
  });

  test("depth cap marks scan truncated, fails --budget closed, and matches --diff base depth bound", () => {
    const repo = makeTempDir("gstack-prose-depth-cap-");
    initGitFixture(repo);
    const deepRel = [".github", "instructions", ..."abcdefghijklmnop".split(""), "deep.instructions.md"].join("/");
    writeFile(repo, deepRel, "---\napplyTo: \"**\"\n---\n" + "x".repeat(4000) + "\n");
    gitCmd(repo, ["add", "."]);
    gitCmd(repo, ["commit", "-q", "-m", "deep instructions"]);

    const report = buildProseBill({ repo, budgetTokens: 10_000, diffRef: "HEAD" });
    expect(report.truncated).toBe(true);
    expect(report.ok).toBe(false);
    expect(report.budget?.passed).toBe(false);
    expect(report.warnings.some((w) => w.includes("Walk reached depth cap (16)"))).toBe(true);
    expect(report.diff!.totals.deltaBytes).toBe(0);
    expect(report.diff!.files).toEqual([]);
  });

  test("classifyAgentFile recognizes unindented column-0 YAML list items under paths:", () => {
    const scoped = classifyAgentFile(".claude/rules/scoped.md", "---\npaths:\n- src/**\n---\nScoped rule.\n");
    expect(scoped).toEqual({ tier: "scoped", reason: "claude-path-scoped-rule" });

    const unconditional = classifyAgentFile(
      ".claude/rules/global.md",
      "---\npaths:\ndescription: always active\n---\nUnconditional rule.\n",
    );
    expect(unconditional).toEqual({ tier: "always-on", reason: "claude-unconditional-rule" });
  });

  test("--include-docs --diff resolves symlinked root-linked docs consistently on base and head", () => {
    if (IS_WIN) return;
    const repo = makeTempDir("gstack-prose-linked-sym-");
    initGitFixture(repo);
    writeFile(repo, "notes/arch.md", "# Architecture\nCore invariants live here.\n");
    fs.symlinkSync("notes/arch.md", path.join(repo, "spec.md"));
    writeFile(repo, "AGENTS.md", "# Root\nRead [spec](spec.md) before modifying storage.\n");
    gitCmd(repo, ["add", "."]);
    gitCmd(repo, ["commit", "-q", "-m", "linked symlink doc"]);

    const report = buildProseBill({ repo, includeDocs: true, diffRef: "HEAD" });
    expect(report.files.some((f) => f.path === "spec.md" && f.tier === "reference-doc")).toBe(true);
    expect(report.diff!.totals.deltaBytes).toBe(0);
    expect(report.diff!.files).toEqual([]);
  });

  test("skips gitignored host-render dirs while preserving tracked files, CLAUDE.local.md, and symlink-escape checks (#5522)", () => {
    const parent = makeTempDir("gstack-prose-host-renders-");
    const outsideDir = path.join(parent, "outside");
    writeFile(outsideDir, "secret.md", "OUTSIDE_SECRET\n");
    const repo = path.join(parent, "repo");
    fs.mkdirSync(repo, { recursive: true });
    initGitFixture(repo);

    writeFile(
      repo,
      ".gitignore",
      [
        ".claude/skills/",
        ".agents/",
        ".cursor/",
        ".copilot/",
        ".gemini-cli/",
        ".gbrain/",
        ".gstack/*",
        "!.gstack/ship-policy.json",
        ".gstack/",
        "CLAUDE.local.md",
      ].join("\n") + "\n",
    );
    writeFile(repo, "AGENTS.md", "# Root\nKeep diffs small and verified.\n");
    writeFile(repo, "qa/SKILL.md", "---\nname: qa\ndescription: QA\n---\n# QA skill\n");
    writeFile(repo, ".claude/rules/team.md", "---\npaths:\n  - \"src/**\"\n---\nKeep functions pure.\n");
    writeFile(repo, ".gstack/ship-policy.json", "{}\n");
    writeFile(repo, ".cursor/rules/tracked.mdc", "---\nglobs: \"**/*.ts\"\n---\nTracked override rule.\n");
    gitCmd(repo, ["add", ".gitignore", "AGENTS.md", "qa/SKILL.md", ".claude/rules/team.md"]);
    gitCmd(repo, ["add", "-f", ".gstack/ship-policy.json", ".cursor/rules/tracked.mdc"]);
    gitCmd(repo, ["commit", "-q", "-m", "initial"]);

    // Populate synthetic gitignored host-render dirs (far exceeding maxWalkEntries=150 if traversed)
    for (const hostDir of [".cursor/skills", ".agents/skills", ".copilot/skills", ".gbrain/skills", ".claude/skills"]) {
      for (let i = 0; i < 60; i++) {
        writeFile(
          repo,
          `${hostDir}/gstack-skill-${i}/SKILL.md`,
          `---\nname: gstack-skill-${i}\n---\n# Rendered skill ${i}\nNever run \`rm -rf /tmp/fake-${i}\`.\n`,
        );
      }
    }
    writeFile(repo, ".gstack/local-scratch/run.md", "scratch\n");
    writeFile(repo, "CLAUDE.local.md", "# Local personal instructions\n");

    if (!IS_WIN) {
      // Escaping symlink named after a gitignored host-render dir must still be caught
      fs.symlinkSync(outsideDir, path.join(repo, ".gemini-cli"));
      // Intra-repo symlink pointing into a gitignored host-render dir must be skipped
      fs.symlinkSync(".agents", path.join(repo, "linked-agents"));
    }

    const report = buildProseBill({ repo, diffRef: "HEAD", maxWalkEntries: 150 });
    const paths = report.files.map((f) => f.path);

    expect(report.truncated).toBe(false);
    expect(paths).toContain("AGENTS.md");
    expect(paths).toContain("qa/SKILL.md");
    expect(paths).toContain(".claude/rules/team.md");
    expect(paths).toContain(".cursor/rules/tracked.mdc");
    expect(paths).toContain("CLAUDE.local.md");
    expect(paths.some((p) => p.startsWith(".agents/"))).toBe(false);
    expect(paths.some((p) => p.startsWith(".cursor/skills/"))).toBe(false);
    expect(paths.some((p) => p.startsWith(".copilot/"))).toBe(false);
    expect(paths.some((p) => p.startsWith(".gbrain/"))).toBe(false);
    expect(paths.some((p) => p.startsWith(".claude/skills/"))).toBe(false);
    expect(paths.some((p) => p.startsWith("linked-agents/"))).toBe(false);
    expect(report.warnings.some((w) => w.includes("CLAUDE.local.md") && w.includes("gitignored"))).toBe(true);
    if (!IS_WIN) {
      expect(report.findings.some((f) => f.code === "SYMLINK_ESCAPE" && f.file === ".gemini-cli")).toBe(true);
    }
  });

  test("standalone directory nested inside a parent git repo's gitignored folder still bills its own files", () => {
    const parent = makeTempDir("gstack-prose-nested-nongit-");
    initGitFixture(parent);
    writeFile(parent, ".gitignore", "scratch/\n");
    writeFile(parent, "AGENTS.md", "# Parent\n");
    gitCmd(parent, ["add", "."]);
    gitCmd(parent, ["commit", "-q", "-m", "parent"]);

    const nested = path.join(parent, "scratch", "standalone");
    writeFile(nested, "AGENTS.md", "# Standalone root\n");
    writeFile(nested, "skills/lint/SKILL.md", "---\nname: lint\n---\n# Lint\n");

    const report = buildProseBill({ repo: nested });
    expect(report.files.map((f) => f.path)).toEqual(["AGENTS.md", "skills/lint/SKILL.md"]);
  });

  test("preserves nested CLAUDE.local.md and symlink-escape checks inside non-ignored dirs with only ignored entries (#5522)", () => {
    const parent = makeTempDir("gstack-prose-nonignored-ancestor-");
    const outsideFile = writeFile(parent, "secret.md", "OUTSIDE_SECRET\n");
    const repo = path.join(parent, "repo");
    fs.mkdirSync(repo, { recursive: true });
    initGitFixture(repo);

    writeFile(repo, ".gitignore", ".claude/skills/\nCLAUDE.local.md\n");
    writeFile(repo, "AGENTS.md", "# Root\n");
    gitCmd(repo, ["add", "."]);
    gitCmd(repo, ["commit", "-q", "-m", "initial"]);

    writeFile(repo, ".claude/skills/foo/SKILL.md", "---\nname: foo\n---\n# Foo\n");
    writeFile(repo, ".claude/CLAUDE.local.md", "# Nested Claude local notes\n");
    writeFile(repo, "packages/web/CLAUDE.local.md", "# Web local notes\n");
    if (!IS_WIN) {
      fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
      fs.symlinkSync(outsideFile, path.join(repo, "sub", "CLAUDE.local.md"));
    }

    const report = buildProseBill({ repo, diffRef: "HEAD" });
    const paths = report.files.map((f) => f.path);
    expect(paths).toContain(".claude/CLAUDE.local.md");
    expect(paths).toContain("packages/web/CLAUDE.local.md");
    expect(paths.some((p) => p.startsWith(".claude/skills/"))).toBe(false);
    expect(report.warnings.some((w) => w.includes(".claude/CLAUDE.local.md") && w.includes("gitignored"))).toBe(true);
    expect(report.warnings.some((w) => w.includes("packages/web/CLAUDE.local.md") && w.includes("gitignored"))).toBe(true);
    if (!IS_WIN) {
      expect(report.findings.some((f) => f.code === "SYMLINK_ESCAPE" && f.file === "sub/CLAUDE.local.md")).toBe(true);
    }
  });

  test("skips gitignored subdirectories reached through a symlink to their tracked parent directory (#5522)", () => {
    if (IS_WIN) return;
    const repo = makeTempDir("gstack-prose-sym-parent-");
    initGitFixture(repo);
    writeFile(repo, ".gitignore", ".claude/skills/\n");
    writeFile(repo, "AGENTS.md", "# Root\n");
    writeFile(repo, ".claude/rules/team.md", "---\npaths:\n  - \"src/**\"\n---\nTeam rule.\n");
    gitCmd(repo, ["add", "."]);
    gitCmd(repo, ["commit", "-q", "-m", "initial"]);

    writeFile(repo, ".claude/skills/foo/SKILL.md", "---\nname: foo\n---\n# Foo\n");
    fs.symlinkSync(".claude", path.join(repo, "alias-claude"));

    const report = buildProseBill({ repo });
    const paths = report.files.map((f) => f.path);
    expect(paths).toContain(".claude/rules/team.md");
    expect(paths.some((p) => p.startsWith(".claude/skills/"))).toBe(false);
    expect(paths.some((p) => p.startsWith("alias-claude/skills/"))).toBe(false);
  });
});
