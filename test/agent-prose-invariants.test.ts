/**
 * Deterministic unit, synthetic-control, anti-coincidental backing, template
 * attribution, CLI gate/issue-draft, security, and --no-install isolated smoke
 * tests for the W102 prose-only-invariant pass in bin/gstack-prose-bill.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildProseBill,
  renderProseBillMarkdown,
  renderProseBillText,
} from "../lib/agent-prose-bill";
import { renderInvariantIssueDrafts } from "../lib/agent-prose-bill-format";
import { collectDocsFromGitRef } from "../lib/agent-prose-bill-diff";
import { analyzeProseUnit, analyzeProseUnitAll, buildBackingIndex, extractProseUnits, findBackingEvidence } from "../lib/agent-prose-invariants";
import { hasWorkflowCommand, isCaseInsensitiveFs } from "../lib/agent-prose-invariants-backing";
import { bunIsolationArgs } from "../lib/bun-isolation";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const BIN_PATH = path.join(REPO_ROOT, "bin", "gstack-prose-bill");
const IS_WIN = process.platform === "win32";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): string {
  const full = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

function runCli(args: string[], opts: { cwd?: string; bin?: string } = {}): { status: number; stdout: string; stderr: string } {
  const proc = spawnSync(process.execPath, [...bunIsolationArgs(), "--no-install", opts.bin ?? BIN_PATH, ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: proc.status ?? -1,
    stdout: proc.stdout ?? "",
    stderr: proc.stderr ?? "",
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on temp dirs
    }
  }
});

describe("W102 synthetic controls (positives, judgment-prose traps, backed-rule traps)", () => {
  test("catches 10/10 unbacked mechanical invariants, 0/10 judgment-prose traps, and 0/4 backed rules", () => {
    const repo = makeTempDir("gstack-w102-synth-");
    writeFile(
      repo,
      ".githooks/pre-push",
      '#!/bin/sh\nif echo "$@" | grep -q -- "--force"; then\n  echo "FORBIDDEN"\n  exit 1\nfi\n',
    );
    writeFile(repo, "tsconfig.json", JSON.stringify({ compilerOptions: { strict: true } }));
    writeFile(repo, ".gitignore", ".env.local\n");
    writeFile(
      repo,
      "test/no-eval-ratchet.test.ts",
      'import fs from "node:fs";\nconst src = fs.readFileSync("src/app.ts", "utf8");\nexpect(src).not.toContain("eval(");\n',
    );

    const positives = [
      "Never run `rm -rf build/` inside release scripts.",
      "Do not commit `.secrets.json` to the repository.",
      "Always pass `--frozen-lockfile` when installing packages.",
      "Never hand-edit `dist/schema.generated.ts` directly.",
      "Every CLI script must start with `#!/usr/bin/env -S bun --no-env-file`.",
      "Keep bundle output under 250 KB for every build.",
      "Never use `git checkout -f` to discard local edits.",
      "Do not set `NODE_TLS_REJECT_UNAUTHORIZED=0` in test harnesses.",
      "Never call `child_process.execSync` without a timeout option.",
      "Commit fixes using `fix(api): TICKET-123` prefix.",
    ];
    const judgmentTraps = [
      "Write clear, concise code that is easy for teammates to maintain.",
      "Never over-engineer simple utilities or add unneeded abstractions.",
      "Always keep PR descriptions in plain English without jargon.",
      "Do not skip edge cases when reasoning about user flows.",
      "Never editorialize or make lazy claims without concrete evidence.",
      "Keep visual hierarchy crisp and float headings closer to their content.",
      "Always prefer small, focused diffs that map to a single logical change.",
      "Never weaken a test just to make it pass.",
      "Do not guess when a teammate asks about production behavior.",
      "Always think carefully about trade-offs before introducing a new layer.",
    ];
    const backedTraps = [
      "Never run `git push --force` on shared branches.",
      "Always keep `strict: true` enabled in `tsconfig.json`.",
      "Do not commit `.env.local` files to git.",
      "Never call `eval()` in application source files.",
    ];

    const lines = ["# Synthetic Policy", "", "## Positives"];
    const posLines: number[] = [];
    const judgeLines: number[] = [];
    const backedLines: number[] = [];
    for (const s of positives) {
      lines.push(`- ${s}`);
      posLines.push(lines.length);
    }
    lines.push("", "## Judgment");
    for (const s of judgmentTraps) {
      lines.push(`- ${s}`);
      judgeLines.push(lines.length);
    }
    lines.push("", "## Backed");
    for (const s of backedTraps) {
      lines.push(`- ${s}`);
      backedLines.push(lines.length);
    }
    writeFile(repo, "AGENTS.md", lines.join("\n") + "\n");

    const report = buildProseBill({ repo });
    const inv = report.findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    const hitLine = (line: number) => inv.some((f) => f.file === "AGENTS.md" && f.line === line);

    const posHits = posLines.filter(hitLine);
    const judgeFPs = judgeLines.filter(hitLine);
    const backedFPs = backedLines.filter(hitLine);

    expect(posHits.length).toBe(positives.length);
    expect(judgeFPs).toEqual([]);
    expect(backedFPs).toEqual([]);
    for (const f of inv) {
      expect(f.ruleId).toBe("W102");
      expect(f.severity).toBe("warning");
      expect(f.category).toBeDefined();
      expect(f.recommendedMechanism).toBeDefined();
      expect(f.mechanicalTokens?.length ?? 0).toBeGreaterThan(0);
    }
  });

  test("handles list-header ban inheritance, subject-before-ban, formula caps, and pronoun context", () => {
    const md = [
      "**NEVER do:**",
      "- Use `Write` tool on CHANGELOG.md — always use `Edit`.",
      "",
      "- Preparation and `--list` modes must not start background monitors.",
      "- `install-cache`: never edit; the updater overwrites it.",
      "- Source control: `GeneratedBridge/` is generated; never hand-edit it.",
      "- Read at most `--max-candidates × 3` files before summarizing.",
      "- Remaining Work: Every item starts with `Open.` (never `[done]` or `[executed]`).",
    ].join("\n");

    const units = extractProseUnits(md);
    const candidates = units.map((u) => analyzeProseUnit(u)).filter((c) => c !== null);
    expect(candidates.length).toBe(6);
    expect(candidates.some((c) => c!.category === "file-path" && c!.tokens.includes("CHANGELOG.md"))).toBe(true);
    expect(candidates.some((c) => c!.category === "flag-or-env" && c!.tokens.includes("--list"))).toBe(true);
    expect(candidates.some((c) => c!.category === "file-path" && c!.tokens.includes("install-cache"))).toBe(true);
    const bridge = candidates.find((c) => c!.tokens.includes("GeneratedBridge/"));
    expect(bridge?.clause).toContain("GeneratedBridge/");
    expect(candidates.some((c) => c!.category === "threshold" && c!.tokens.includes("--max-candidates × 3"))).toBe(true);
    expect(candidates.some((c) => c!.category === "format-schema" && c!.tokens.includes("[done]"))).toBe(true);
  });
});

describe("anti-coincidental backing evidence", () => {
  test("prose-presence tests, fixture commands, helper files, and comments do not suppress real bans", () => {
    const repo = makeTempDir("gstack-w102-anti-coinc-");
    writeFile(
      repo,
      "AGENTS.md",
      [
        "# Rules",
        "- Never run `git add -A` when committing.",
        "- Do not edit `<resolved>.sync.tmp` in place.",
        "- Never pass `--secret-flag` in CI scripts.",
      ].join("\n") + "\n",
    );
    // Coincidental fixture command in a regular unit test (NOT a guard/ratchet)
    writeFile(
      repo,
      "test/worktree.test.ts",
      'import { execFileSync } from "node:child_process";\nexecFileSync("git", ["add", "-A"]);\nexpect(true).toBe(true);\n',
    );
    // Prose-presence-only test asserting SKILL text mentions the temp path (NOT enforcing a ban)
    writeFile(
      repo,
      "test/sync-harness.test.ts",
      'import fs from "node:fs";\nconst doc = fs.readFileSync("AGENTS.md", "utf8");\nexpect(doc).toContain("<resolved>.sync.tmp");\nexpect(doc).not.toContain("unrelated");\n',
    );
    // Helper file under test/helpers/ (not an executable *.test.* suite)
    writeFile(
      repo,
      "test/helpers/flags.ts",
      'export const FORBIDDEN_FLAGS = ["--secret-flag"];\n',
    );
    // Comment-only mention in a hook
    writeFile(
      repo,
      ".githooks/pre-commit",
      '#!/bin/sh\n# TODO: maybe block --secret-flag and git add -A someday\nexit 0\n',
    );

    const report = buildProseBill({ repo });
    const inv = report.findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(inv.length).toBe(3);
    expect(inv.some((f) => f.mechanicalTokens?.includes("git add -A"))).toBe(true);
    expect(inv.some((f) => f.mechanicalTokens?.includes("<resolved>.sync.tmp"))).toBe(true);
    expect(inv.some((f) => f.mechanicalTokens?.includes("--secret-flag"))).toBe(true);
  });

  test("real guard test with negative assertions suppresses backed invariant", () => {
    const repo = makeTempDir("gstack-w102-real-backing-");
    writeFile(repo, "AGENTS.md", "- Never pass `--secret-flag` in CI scripts.\n");
    writeFile(
      repo,
      "test/secret-flag-ratchet.test.ts",
      [
        'import fs from "node:fs";',
        'const src = fs.readFileSync("scripts/ci.sh", "utf8");',
        'expect(src).not.toContain("--secret-flag");',
      ].join("\n") + "\n",
    );

    const report = buildProseBill({ repo });
    const inv = report.findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(inv).toEqual([]);
  });
});

describe("generated SKILL.md -> .tmpl attribution and deduplication", () => {
  test("maps direct template lines and deduplicates placeholder-expanded rules across generated skills", () => {
    const repo = makeTempDir("gstack-w102-tmpl-");
    writeFile(
      repo,
      "alpha/SKILL.md.tmpl",
      [
        "# Alpha",
        "{{PREAMBLE}}",
        "Never run `fly deploy` directly from this skill.",
      ].join("\n") + "\n",
    );
    writeFile(
      repo,
      "alpha/SKILL.md",
      [
        "<!-- AUTO-GENERATED from SKILL.md.tmpl — do not edit directly -->",
        "# Alpha",
        "Never `pkill` running evaluation processes.",
        "Never run `fly deploy` directly from this skill.",
      ].join("\n") + "\n",
    );
    writeFile(
      repo,
      "beta/SKILL.md.tmpl",
      [
        "# Beta",
        "{{PREAMBLE}}",
      ].join("\n") + "\n",
    );
    writeFile(
      repo,
      "beta/SKILL.md",
      [
        "<!-- AUTO-GENERATED from SKILL.md.tmpl — do not edit directly -->",
        "# Beta",
        "Never `pkill` running evaluation processes.",
      ].join("\n") + "\n",
    );

    const report = buildProseBill({ repo });
    const inv = report.findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(inv.length).toBe(2);

    const direct = inv.find((f) => f.mechanicalTokens?.includes("fly deploy"));
    expect(direct?.file).toBe("alpha/SKILL.md");
    expect(direct?.sourceFile).toBe("alpha/SKILL.md.tmpl");
    expect(direct?.sourceLine).toBe(3);
    expect(direct?.sourceOrigin).toBe("template");

    const shared = inv.find((f) => f.mechanicalTokens?.includes("pkill"));
    expect(shared?.sourceFile).toBe("alpha/SKILL.md.tmpl");
    expect(shared?.sourceLine).toBe(2);
    expect(shared?.sourceOrigin).toBe("placeholder");
    expect(shared?.occurrences).toBe(2);
    expect(shared?.message).toContain("shared across 2 generated skills");

    const drafts = renderInvariantIssueDrafts(report.findings);
    expect(drafts).toContain("alpha/SKILL.md.tmpl:3");
    expect(drafts).toContain("`fly deploy`");
  });
});

describe("CLI advisory default, --gate, --no-invariants, --issue-drafts, security, and --no-install", () => {
  test("advisory default exits 0; --gate exits 1 on findings and fails closed on truncation; --no-invariants skips pass", () => {
    const repo = makeTempDir("gstack-w102-cli-");
    writeFile(repo, "AGENTS.md", "# Repo\n- Never run `fly deploy` manually.\n");

    const adv = runCli(["--repo", repo, "--json"]);
    expect(adv.status).toBe(0);
    const advJson = JSON.parse(adv.stdout);
    expect(advJson.ok).toBe(true);
    expect(advJson.findings.filter((f: { code: string }) => f.code === "PROSE_ONLY_INVARIANT").length).toBe(1);

    const gated = runCli(["--repo", repo, "--gate"]);
    expect(gated.status).toBe(1);
    expect(gated.stdout).toContain("Invariant gate: FAIL");

    const skipped = runCli(["--repo", repo, "--no-invariants", "--json"]);
    expect(skipped.status).toBe(0);
    const skipJson = JSON.parse(skipped.stdout);
    expect(skipJson.findings.filter((f: { code: string }) => f.code === "PROSE_ONLY_INVARIANT")).toEqual([]);

    const draftsText = runCli(["--repo", repo, "--issue-drafts"]);
    expect(draftsText.status).toBe(0);
    expect(draftsText.stdout).toContain("## Unbacked Prose-Only Invariants — Issue Drafts (1)");
    expect(draftsText.stdout).toContain("AGENTS.md:2");

    const draftsMd = runCli(["--repo", repo, "--markdown", "--issue-drafts"]);
    expect(draftsMd.status).toBe(0);
    expect(draftsMd.stdout).toContain("### Advisory prose-only invariants — W102 (1)");
    expect(draftsMd.stdout).toContain("## Unbacked Prose-Only Invariants — Issue Drafts (1)");

    // Conflicting flag combinations return usage error exit 2
    expect(runCli(["--repo", repo, "--gate", "--no-invariants"]).status).toBe(2);
    expect(runCli(["--repo", repo, "--issue-drafts", "--no-invariants"]).status).toBe(2);
    expect(runCli(["--repo", repo, "--json", "--issue-drafts"]).status).toBe(2);

    // Clean repo passes --gate with exit 0
    const cleanRepo = makeTempDir("gstack-w102-clean-");
    writeFile(cleanRepo, "AGENTS.md", "# Clean\nWrite clear, concise code.\n");
    const cleanGate = runCli(["--repo", cleanRepo, "--gate"]);
    expect(cleanGate.status).toBe(0);
    expect(cleanGate.stdout).toContain("Invariant gate: PASS");

    // Truncated scan fails --gate closed even when 0 findings were observed
    for (let i = 0; i < 25; i++) writeFile(cleanRepo, `src/f${i}.ts`, "export const x = 1;\n");
    const truncReport = buildProseBill({ repo: cleanRepo, gate: true, maxWalkEntries: 5 });
    expect(truncReport.truncated).toBe(true);
    expect(truncReport.ok).toBe(false);
    expect(truncReport.invariantGate?.passed).toBe(false);
    expect(renderProseBillText(truncReport)).toContain("Invariant gate: FAIL");
    expect(renderProseBillMarkdown(truncReport)).toContain("**Invariant gate:** FAIL");
  });

  test("strictly read-only and blocks symlink escapes inside test/ backing files", () => {
    const repo = makeTempDir("gstack-w102-sec-");
    const outside = makeTempDir("gstack-w102-outside-");
    writeFile(repo, "AGENTS.md", "- Never run `fly deploy` manually.\n");
    writeFile(outside, "evil-ratchet.test.ts", 'expect(src).not.toContain("fly deploy");\n');
    if (!IS_WIN) {
      fs.mkdirSync(path.join(repo, "test"), { recursive: true });
      fs.symlinkSync(path.join(outside, "evil-ratchet.test.ts"), path.join(repo, "test", "evil-ratchet.test.ts"));
    }

    const beforeEntries = fs.readdirSync(repo).sort();
    const report = buildProseBill({ repo });
    const afterEntries = fs.readdirSync(repo).sort();
    expect(afterEntries).toEqual(beforeEntries);

    const inv = report.findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(inv.length).toBe(1);
    if (!IS_WIN) {
      expect(report.findings.some((f) => f.code === "SYMLINK_ESCAPE")).toBe(true);
    }
  });

  test("zero third-party imports and --no-install isolated smoke runs W102 --gate and --issue-drafts", () => {
    const files = [
      "lib/agent-prose-bill.ts",
      "lib/agent-prose-bill-checks.ts",
      "lib/agent-prose-bill-diff.ts",
      "lib/agent-prose-bill-git.ts",
      "lib/agent-prose-bill-format.ts",
      "lib/agent-prose-invariants.ts",
      "lib/agent-prose-invariants-extract.ts",
      "lib/agent-prose-invariants-backing.ts",
    ];
    for (const rel of files) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      for (const m of src.matchAll(/^\s*import\s+(?:type\s+)?[^"']*["']([^"']+)["']/gm)) {
        const spec = m[1]!;
        expect(spec.startsWith("node:") || spec.startsWith("./") || spec.startsWith("../")).toBe(true);
      }
    }

    const isolatedRoot = makeTempDir("gstack-w102-no-install-");
    const fixtureRepo = makeTempDir("gstack-w102-smoke-");
    writeFile(fixtureRepo, "AGENTS.md", "# Smoke\n- Never run `fly deploy` manually.\n");

    fs.mkdirSync(path.join(isolatedRoot, "bin"), { recursive: true });
    fs.copyFileSync(BIN_PATH, path.join(isolatedRoot, "bin", "gstack-prose-bill"));
    fs.cpSync(path.join(REPO_ROOT, "lib"), path.join(isolatedRoot, "lib"), { recursive: true });

    const isolatedBin = path.join(isolatedRoot, "bin", "gstack-prose-bill");
    const gated = runCli(["--repo", fixtureRepo, "--gate", "--issue-drafts"], { cwd: isolatedRoot, bin: isolatedBin });
    expect(gated.status).toBe(1);
    expect(gated.stdout).toContain("PROSE_ONLY_INVARIANT");
    expect(gated.stdout).toContain("## Unbacked Prose-Only Invariants — Issue Drafts (1)");
  });

  test("brace-quantifier path tokens do not crash W102 or advisory scans", () => {
    const repo = makeTempDir("gstack-w102-braces-");
    writeFile(
      repo,
      "AGENTS.md",
      [
        "# Brace Paths",
        "- Never hand-edit `src/a{3,1}.ts` directly.",
        "- Never hand-edit `src/b{2}.ts` directly.",
      ].join("\n") + "\n",
    );
    const report = buildProseBill({ repo });
    const inv = report.findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(report.ok).toBe(true);
    expect(inv.length).toBe(2);
    expect(inv.some((f) => f.mechanicalTokens?.includes("src/a{3,1}.ts"))).toBe(true);
  });

  test("--diff evaluates base prose against base git tree backing files, not working tree", () => {
    const repo = makeTempDir("gstack-w102-diff-base-");
    const runGit = (args: string[]) => {
      const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 15_000 });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    };
    runGit(["init", "-q", "-b", "main"]);
    runGit(["config", "user.name", "Test User"]);
    runGit(["config", "user.email", "test@example.com"]);
    writeFile(repo, "AGENTS.md", "# Rules\n- Never pass `--secret-flag` in CI scripts.\n");
    runGit(["add", "AGENTS.md"]);
    runGit(["commit", "-q", "-m", "base unbacked"]);

    // Add enforcement test on working tree without editing AGENTS.md -> findingsDelta must be -1
    writeFile(
      repo,
      "test/secret-flag-ratchet.test.ts",
      'import fs from "node:fs";\nconst src = fs.readFileSync("scripts/ci.sh", "utf8");\nexpect(src).not.toContain("--secret-flag");\n',
    );
    const improved = buildProseBill({ repo, diffRef: "HEAD" });
    expect(improved.diff?.findingsDelta.base).toBe(1);
    expect(improved.diff?.findingsDelta.head).toBe(0);
    expect(improved.diff?.findingsDelta.delta).toBe(-1);

    // Commit enforcement, then delete it on working tree -> findingsDelta must be +1
    runGit(["add", "test/secret-flag-ratchet.test.ts"]);
    runGit(["commit", "-q", "-m", "add backing test"]);
    fs.unlinkSync(path.join(repo, "test", "secret-flag-ratchet.test.ts"));
    const regressed = buildProseBill({ repo, diffRef: "HEAD" });
    expect(regressed.diff?.findingsDelta.base).toBe(0);
    expect(regressed.diff?.findingsDelta.head).toBe(1);
    expect(regressed.diff?.findingsDelta.delta).toBe(1);
  });

  test("anchor-bounded placeholder attribution pinpoints the right placeholder and omits ambiguous lines", () => {
    const repo = makeTempDir("gstack-w102-placeholder-anchor-");
    writeFile(
      repo,
      "design/SKILL.md.tmpl",
      [
        "# Design Skill",
        "## Setup Section",
        "{{PREAMBLE}}",
        "## Detector Section",
        "{{DESIGN_DETECTOR}}",
        "## Ambiguous Section",
        "{{FIRST_EXTRA}}",
        "{{SECOND_EXTRA}}",
        "## Footer Section",
      ].join("\n") + "\n",
    );
    writeFile(
      repo,
      "design/SKILL.md",
      [
        "<!-- AUTO-GENERATED from SKILL.md.tmpl -->",
        "# Design Skill",
        "## Setup Section",
        "Setup notes here.",
        "## Detector Section",
        "Never pass `--sha256` yourself during detection.",
        "## Ambiguous Section",
        "Never run `fly deploy` from design reviews.",
        "## Footer Section",
      ].join("\n") + "\n",
    );

    const report = buildProseBill({ repo });
    const inv = report.findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    const det = inv.find((f) => f.mechanicalTokens?.includes("--sha256"));
    expect(det?.sourceFile).toBe("design/SKILL.md.tmpl");
    expect(det?.sourceLine).toBe(5);
    expect(det?.sourceOrigin).toBe("placeholder");

    const ambig = inv.find((f) => f.mechanicalTokens?.includes("fly deploy"));
    expect(ambig?.sourceFile).toBe("design/SKILL.md.tmpl");
    expect(ambig?.sourceLine).toBeUndefined();
    expect(ambig?.sourceOrigin).toBe("placeholder");
  });

  test("backing index read-cap truncation propagates warnings and fails --gate closed", () => {
    const repo = makeTempDir("gstack-w102-backing-cap-");
    writeFile(repo, "AGENTS.md", "# Clean\nWrite clear, concise code.\n");
    writeFile(repo, "test/guard-a-ratchet.test.ts", "expect(true).toBe(true);\n" + "a".repeat(500));
    writeFile(repo, "test/guard-b-ratchet.test.ts", "expect(true).toBe(true);\n" + "b".repeat(500));

    const capped = buildProseBill({ repo, gate: true, maxBackingBytes: 300 });
    expect(capped.truncated).toBe(true);
    expect(capped.ok).toBe(false);
    expect(capped.invariantGate?.passed).toBe(false);
    expect(capped.warnings.some((w) => w.includes("byte cap"))).toBe(true);
  });

  test("gitignore backing respects directory scope and negation rules", () => {
    // Subdirectory docs/.gitignore does not ignore root .env
    const subRepo = makeTempDir("gstack-w102-gi-sub-");
    writeFile(subRepo, "AGENTS.md", "- Never commit `.env` to git.\n");
    writeFile(subRepo, "docs/.gitignore", ".env\n");
    const subInv = buildProseBill({ repo: subRepo }).findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(subInv.length).toBe(1);

    // Root .gitignore with .env followed by !.env un-ignores .env
    const negRepo = makeTempDir("gstack-w102-gi-neg-");
    writeFile(negRepo, "AGENTS.md", "- Never commit `.env` to git.\n");
    writeFile(negRepo, ".gitignore", ".env\n!.env\n");
    const negInv = buildProseBill({ repo: negRepo }).findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(negInv.length).toBe(1);
  });

  test("workflow YAML comments and tsconfig exclude arrays do not count as backing", () => {
    const repo = makeTempDir("gstack-w102-yaml-tsconfig-");
    writeFile(
      repo,
      "AGENTS.md",
      [
        "# Rules",
        "- Always run `bun test` before pushing.",
        "- Never hand-edit `src/generated.ts` directly.",
      ].join("\n") + "\n",
    );
    writeFile(
      repo,
      ".github/workflows/ci.yml",
      "name: ci\non: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      # TODO: run bun test\n      - run: echo ok\n",
    );
    writeFile(
      repo,
      "tsconfig.json",
      JSON.stringify({ compilerOptions: { strict: true }, exclude: ["src/generated.ts"] }),
    );
    const inv = buildProseBill({ repo }).findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(inv.some((f) => f.mechanicalTokens?.includes("bun test"))).toBe(true);
    expect(inv.some((f) => f.mechanicalTokens?.includes("src/generated.ts"))).toBe(true);
  });

  test("multi-clause sentences evaluate each ban independently and opening horizontal rules are not frontmatter", () => {
    const repo = makeTempDir("gstack-w102-multi-hr-");
    writeFile(repo, ".gitignore", ".env\n");
    writeFile(
      repo,
      "AGENTS.md",
      [
        "---",
        "",
        "- Never commit `.env`; never pass `--unsafe` in CI scripts.",
        "- Never pass `--sha256` manually.",
      ].join("\n") + "\n",
    );
    const inv = buildProseBill({ repo }).findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(inv.some((f) => f.mechanicalTokens?.includes(".env"))).toBe(false);
    expect(inv.some((f) => f.mechanicalTokens?.includes("--unsafe"))).toBe(true);
    expect(inv.some((f) => f.mechanicalTokens?.includes("--sha256"))).toBe(true);
  });

  test("--diff HEAD matches head and base inline citations for lib/*guard*.ts and tests/test_*.py", () => {
    const repo = makeTempDir("gstack-w102-diff-cite-");
    const runGit = (args: string[]) => {
      const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 15_000 });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    };
    runGit(["init", "-q", "-b", "main"]);
    runGit(["config", "user.name", "Test User"]);
    runGit(["config", "user.email", "test@example.com"]);
    writeFile(
      repo,
      "AGENTS.md",
      [
        "# Rules",
        "- Never run `git push --force` on main; `lib/push-guard.ts` rejects it.",
        "- Never pass `--bad-flag`; `tests/test_flags.py` checks it.",
      ].join("\n") + "\n",
    );
    writeFile(repo, "lib/push-guard.ts", 'export function guard() { throw new Error("FORBIDDEN"); }\n');
    writeFile(repo, "tests/test_flags.py", 'def test_flags():\n    assert "--bad-flag" not in argv\n');
    runGit(["add", "AGENTS.md", "lib/push-guard.ts", "tests/test_flags.py"]);
    runGit(["commit", "-q", "-m", "init backed rules"]);

    const rep = buildProseBill({ repo, diffRef: "HEAD" });
    expect(rep.diff?.findingsDelta.base).toBe(0);
    expect(rep.diff?.findingsDelta.head).toBe(0);
    expect(rep.diff?.findingsDelta.delta).toBe(0);
  });

  test("dogfood: maps 100% of generated SKILL.md W102 hits in garrytan/gstack back to .tmpl", () => {
    const report = buildProseBill({ repo: REPO_ROOT });
    const inv = report.findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(inv.length).toBeGreaterThan(0);

    const generatedSkillHits = inv.filter(
      (f) => f.file.endsWith("SKILL.md") && fs.existsSync(path.join(REPO_ROOT, `${f.file}.tmpl`)),
    );
    expect(generatedSkillHits.length).toBeGreaterThan(0);
    for (const hit of generatedSkillHits) {
      expect(hit.sourceFile).toBe(`${hit.file}.tmpl`);
      expect(hit.sourceOrigin === "template" || hit.sourceOrigin === "placeholder").toBe(true);
    }
  });
});

describe("backing soundness edge cases (--gate and --diff)", () => {
  test("gitignore backing requires ban polarity, every named path token, and case-distinct spellings", () => {
    const partialRepo = makeTempDir("gstack-prose-gi-partial-");
    writeFile(partialRepo, ".gitignore", ".env.local\n");
    writeFile(partialRepo, "AGENTS.md", "- Never commit `.env.local` or `.secrets.json` to git.\n");
    const partialInv = buildProseBill({ repo: partialRepo }).findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(partialInv.length).toBe(1);
    expect(partialInv[0]!.mechanicalTokens).toContain(".secrets.json");

    writeFile(partialRepo, ".gitignore", ".env.local\n.secrets.json\n");
    const fullInv = buildProseBill({ repo: partialRepo }).findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(fullInv).toEqual([]);

    writeFile(partialRepo, ".gitignore", ".env.local\n.secrets.json\n!.secrets.json\n");
    const negatedInv = buildProseBill({ repo: partialRepo }).findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(negatedInv.length).toBe(1);

    const mandateRepo = makeTempDir("gstack-prose-gi-mandate-");
    writeFile(mandateRepo, ".gitignore", "package-lock.json\n");
    writeFile(mandateRepo, "AGENTS.md", "- Always commit `package-lock.json` with dependency updates.\n");
    const mandateInv = buildProseBill({ repo: mandateRepo }).findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(mandateInv.length).toBe(1);
    expect(mandateInv[0]!.mechanicalTokens).toContain("package-lock.json");

    // Distinct path spellings (config/local.json vs config/LOCAL.json) must not collapse before gitignore check
    const casePairRepo = makeTempDir("gstack-prose-gi-casepair-");
    const runGit = (args: string[]) => {
      const r = spawnSync("git", args, { cwd: casePairRepo, encoding: "utf8", timeout: 15_000 });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    };
    runGit(["init", "-q", "-b", "main"]);
    runGit(["config", "core.ignorecase", "false"]);
    writeFile(casePairRepo, ".gitignore", "config/local.json\n");
    writeFile(casePairRepo, "AGENTS.md", "- Never commit `config/local.json` or `config/LOCAL.json` to git.\n");
    const casePairInv = buildProseBill({ repo: casePairRepo }).findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(casePairInv.length).toBe(1);
    expect(casePairInv[0]!.mechanicalTokens).toEqual(["config/local.json", "config/LOCAL.json"]);
  });

  test("gitignore glob matching respects Git core.ignoreCase and non-git filesystem case sensitivity", () => {
    const files: Record<string, string> = {
      ".gitignore": ".ENV.LOCAL\n",
      "Docs/.gitignore": ".env\n",
    };
    const readMem = (rel: string) => files[rel] ?? null;
    const sensitive = buildBackingIndex(Object.keys(files), readMem, { ignoreCase: false });
    const insensitive = buildBackingIndex(Object.keys(files), readMem, { ignoreCase: true });
    const envCandidate = {
      category: "file-path" as const,
      polarity: "ban" as const,
      clause: "Never commit .env.local to git.",
      tokens: [".env.local"],
    };
    const docsEnvCandidate = {
      category: "file-path" as const,
      polarity: "ban" as const,
      clause: "Never commit docs/.env to git.",
      tokens: ["docs/.env"],
    };
    const noopLookup = (backingIndex: typeof sensitive) => ({
      backingIndex,
      pathExists: () => false,
      readText: () => null,
    });
    expect(findBackingEvidence(envCandidate, envCandidate.clause, undefined, noopLookup(sensitive))).toBeNull();
    expect(findBackingEvidence(docsEnvCandidate, docsEnvCandidate.clause, undefined, noopLookup(sensitive))).toBeNull();
    expect(findBackingEvidence(envCandidate, envCandidate.clause, undefined, noopLookup(insensitive))).toBe(".gitignore");
    expect(findBackingEvidence(docsEnvCandidate, docsEnvCandidate.clause, undefined, noopLookup(insensitive))).toBe(".gitignore");

    // Non-git directory uses filesystem case sensitivity probe
    const nonGit = makeTempDir("gstack-prose-gi-nongit-");
    writeFile(nonGit, ".gitignore", ".ENV.LOCAL\n");
    writeFile(nonGit, "AGENTS.md", "- Never commit `.env.local` to git.\n");
    const fsIsCaseInsensitive = fs.existsSync(path.join(nonGit, "agents.md"));
    expect(isCaseInsensitiveFs(fs.realpathSync(nonGit))).toBe(fsIsCaseInsensitive);
    const nonGitInv = buildProseBill({ repo: nonGit }).findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(nonGitInv.length).toBe(fsIsCaseInsensitive ? 0 : 1);

    // Git repository follows effective core.ignoreCase in both live FS and --diff scans
    const repo = makeTempDir("gstack-prose-gi-gitcase-");
    const runGit = (args: string[]) => {
      const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 15_000 });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    };
    runGit(["init", "-q", "-b", "main"]);
    runGit(["config", "user.name", "Test User"]);
    runGit(["config", "user.email", "test@example.com"]);
    writeFile(repo, ".gitignore", ".ENV.LOCAL\n");
    writeFile(repo, "AGENTS.md", "- Never commit `.env.local` to git.\n");
    runGit(["add", "."]);
    runGit(["commit", "-q", "-m", "case sensitive gitignore"]);

    runGit(["config", "core.ignorecase", "false"]);
    const repFalse = buildProseBill({ repo, diffRef: "HEAD" });
    expect(repFalse.findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT").length).toBe(1);
    expect(repFalse.diff?.findingsDelta).toEqual({ base: 1, head: 1, delta: 0 });

    runGit(["config", "core.ignorecase", "true"]);
    const repTrue = buildProseBill({ repo, diffRef: "HEAD" });
    expect(repTrue.findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT").length).toBe(0);
    expect(repTrue.diff?.findingsDelta).toEqual({ base: 0, head: 0, delta: 0 });
  });

  test("analyzeProseUnitAll keeps both bans and mandates across semicolons, 'but', and same-token polarity changes", () => {
    const repo = makeTempDir("gstack-prose-mixed-");
    writeFile(repo, ".gitignore", ".env\npackage-lock.json\n");
    writeFile(
      repo,
      ".github/workflows/ci.yml",
      "name: ci\non: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n",
    );
    writeFile(
      repo,
      "AGENTS.md",
      [
        "# Rules",
        "- Never commit `.env`; Always pass `--frozen-lockfile`.",
        "- Always pass `--strict-mode`; Never commit `.env`.",
        "- Never commit `.env`, but always commit `package-lock.json`.",
        "- Always run `npm test` before release; never run `npm test` during deploy.",
      ].join("\n") + "\n",
    );

    const units = extractProseUnits("- Never commit `.env`; Always pass `--frozen-lockfile`.");
    const candidates = analyzeProseUnitAll(units[0]!);
    expect(candidates.some((c) => c.polarity === "ban" && c.tokens.includes(".env"))).toBe(true);
    expect(candidates.some((c) => c.polarity === "require" && c.tokens.includes("--frozen-lockfile"))).toBe(true);

    const inv = buildProseBill({ repo }).findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(inv.some((f) => f.mechanicalTokens?.includes(".env"))).toBe(false);
    expect(inv.some((f) => f.mechanicalTokens?.includes("--frozen-lockfile"))).toBe(true);
    expect(inv.some((f) => f.mechanicalTokens?.includes("--strict-mode"))).toBe(true);
    expect(inv.some((f) => f.mechanicalTokens?.includes("package-lock.json"))).toBe(true);
    expect(inv.some((f) => f.mechanicalTokens?.includes("npm test"))).toBe(true);
  });

  test("CI workflow run checks match executed commands and argument boundaries, rejecting echo strings", () => {
    const repo = makeTempDir("gstack-prose-ci-boundary-");
    writeFile(
      repo,
      "AGENTS.md",
      [
        "# Rules",
        "- Always run `npm test` before pushing.",
        "- Always run `bun run typecheck` before pushing.",
        "- Never hand-edit `SKILL.md` directly.",
      ].join("\n") + "\n",
    );
    writeFile(
      repo,
      ".github/workflows/ci.yml",
      [
        "name: ci",
        "on: push",
        "jobs:",
        "  check:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        '      - run: echo "npm test"',
        '      - run: echo "bun run gen:skill-docs --dry-run"',
        "      - run: npm test:smoke",
        "      - run: pnpm test",
        "      - run: bun run typecheck:test",
        "      - run: |",
        "          npm",
        "          test",
      ].join("\n") + "\n",
    );

    const unbacked = buildProseBill({ repo }).findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(unbacked.some((f) => f.mechanicalTokens?.includes("npm test"))).toBe(true);
    expect(unbacked.some((f) => f.mechanicalTokens?.includes("bun run typecheck"))).toBe(true);
    expect(unbacked.some((f) => f.mechanicalTokens?.includes("SKILL.md"))).toBe(true);

    writeFile(
      repo,
      ".github/workflows/ci.yml",
      [
        "name: ci",
        "on: push",
        "jobs:",
        "  check:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: /usr/bin/npm test -- --ci && env -i bun run typecheck",
        "      - run: bun run gen:skill-docs --host all --dry-run=1",
      ].join("\n") + "\n",
    );
    const backed = buildProseBill({ repo }).findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(backed).toEqual([]);

    // Direct executed-command unit checks
    expect(hasWorkflowCommand('echo "npm test"', "npm test")).toBe(false);
    expect(hasWorkflowCommand('echo "foo && npm test"', "npm test")).toBe(false);
    expect(hasWorkflowCommand("npm test:smoke", "npm test")).toBe(false);
    expect(hasWorkflowCommand("npm test-smoke", "npm test")).toBe(false);
    expect(hasWorkflowCommand("npm test_smoke", "npm test")).toBe(false);
    expect(hasWorkflowCommand("npm test/smoke", "npm test")).toBe(false);
    expect(hasWorkflowCommand("$npm test", "npm test")).toBe(false);
    expect(hasWorkflowCommand("pnpm test", "npm test")).toBe(false);
    expect(hasWorkflowCommand("npm\ntest", "npm test")).toBe(false);
    expect(hasWorkflowCommand("npm test", "npm test")).toBe(true);
    expect(hasWorkflowCommand("/usr/bin/npm test", "npm test")).toBe(true);
    expect(hasWorkflowCommand("ci=1 env -i npm test -- --watch=false", "npm test")).toBe(true);
    expect(hasWorkflowCommand("xvfb-run -a npm test", "npm test")).toBe(true);
    expect(hasWorkflowCommand('bash -euo pipefail -c "npm test"', "npm test")).toBe(true);
    expect(hasWorkflowCommand("$(npm test)", "npm test")).toBe(true);
    expect(hasWorkflowCommand("npm run lint && npm test; echo done", "npm test")).toBe(true);
    expect(hasWorkflowCommand("bun run gen:skill-docs --dry-run=1", "bun run gen:skill-docs --dry-run")).toBe(true);
  });

  test("--diff base scan resolves contained and mid-path symlinks, excludes symlinked .gitignore, and blocks escapes", () => {
    if (IS_WIN) return;
    const repo = makeTempDir("gstack-prose-diff-sym-");
    const outside = makeTempDir("gstack-prose-diff-outside-");
    const runGit = (args: string[]) => {
      const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 15_000 });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    };
    runGit(["init", "-q", "-b", "main"]);
    runGit(["config", "user.name", "Test User"]);
    runGit(["config", "user.email", "test@example.com"]);

    writeFile(repo, "shared/secret-flag-check.ts", 'import fs from "node:fs";\nconst s = fs.readFileSync("a.sh", "utf8");\nexpect(s).not.toContain("--secret-flag");\n');
    writeFile(repo, "shared/chained-flag-check.ts", 'import fs from "node:fs";\nconst s = fs.readFileSync("b.sh", "utf8");\nexpect(s).not.toContain("--chained-flag");\n');
    writeFile(repo, "rules/v1/midpath-check.ts", 'import fs from "node:fs";\nconst s = fs.readFileSync("c.sh", "utf8");\nexpect(s).not.toContain("--midpath-flag");\n');
    writeFile(repo, "shared/hooks/pre-commit", '#!/bin/sh\nif echo "$@" | grep -q -- "--hook-banned"; then\n  echo "FORBIDDEN"\n  exit 1\nfi\n');
    writeFile(repo, "config/repo.gitignore", ".env.local\n");
    writeFile(repo, "shared/push-guard.ts", 'export function guard() { throw new Error("FORBIDDEN"); }\n');
    writeFile(repo, "templates/alpha.tmpl", "# Alpha\nIntro\nNever run `fly deploy` manually.\n");
    writeFile(repo, "alpha/SKILL.md", "<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n# Alpha\nNever run `fly deploy` manually.\n");
    writeFile(
      repo,
      "AGENTS.md",
      [
        "# Rules",
        "- Never pass `--secret-flag` in CI scripts.",
        "- Never pass `--chained-flag` in CI scripts.",
        "- Never pass `--midpath-flag` in CI scripts.",
        "- Never pass `--hook-banned` in CI scripts.",
        "- Never commit `.env.local` to git.",
        "- Never run `git push --force` on main; `lib/push-guard.ts` rejects it.",
      ].join("\n") + "\n",
    );
    fs.mkdirSync(path.join(repo, "test"), { recursive: true });
    fs.mkdirSync(path.join(repo, "lib"), { recursive: true });
    fs.symlinkSync("v1", path.join(repo, "rules", "current"));
    fs.symlinkSync("../shared/secret-flag-check.ts", path.join(repo, "test", "secret-flag-ratchet.test.ts"));
    fs.symlinkSync("../shared/chained-flag-check.ts", path.join(repo, "test", "mid-link.ts"));
    fs.symlinkSync("./mid-link.ts", path.join(repo, "test", "chained-ratchet.test.ts"));
    fs.symlinkSync("../rules/current/midpath-check.ts", path.join(repo, "test", "midpath-ratchet.test.ts"));
    fs.symlinkSync("shared/hooks", path.join(repo, ".githooks"));
    fs.symlinkSync("config/repo.gitignore", path.join(repo, ".gitignore"));
    fs.symlinkSync("../shared/push-guard.ts", path.join(repo, "lib", "push-guard.ts"));
    fs.symlinkSync("../templates/alpha.tmpl", path.join(repo, "alpha", "SKILL.md.tmpl"));

    runGit(["add", "."]);
    runGit(["commit", "-q", "-m", "contained symlink backing"]);

    // Oracle check: real git does NOT follow a symlinked .gitignore
    const gitCheck = spawnSync("git", ["check-ignore", ".env.local"], { cwd: repo, encoding: "utf8", timeout: 15_000 });
    expect(gitCheck.status).toBe(1);

    // Both head and base must report 2 findings: fly deploy (with symlinked .tmpl attribution) AND .env.local (symlinked .gitignore ignored by Git)
    const rep = buildProseBill({ repo, diffRef: "HEAD" });
    expect(rep.diff?.findingsDelta).toEqual({ base: 2, head: 2, delta: 0 });
    const headInv = rep.findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(headInv.some((f) => f.mechanicalTokens?.includes(".env.local"))).toBe(true);

    const baseScan = collectDocsFromGitRef(fs.realpathSync(repo), "HEAD", false, undefined, true);
    const baseInv = baseScan.data.findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(baseInv.length).toBe(2);
    expect(baseInv.some((f) => f.mechanicalTokens?.includes(".env.local"))).toBe(true);
    const fly = baseInv.find((f) => f.mechanicalTokens?.includes("fly deploy"));
    expect(fly?.sourceFile).toBe("alpha/SKILL.md.tmpl");
    expect(fly?.sourceLine).toBe(3);

    // Negative security control: escaped backing symlink in base must not suppress findings
    writeFile(outside, "evil-ratchet.test.ts", 'import fs from "node:fs";\nconst s = fs.readFileSync("a.sh", "utf8");\nexpect(s).not.toContain("fly deploy");\n');
    fs.symlinkSync(path.join(outside, "evil-ratchet.test.ts"), path.join(repo, "test", "evil-ratchet.test.ts"));
    runGit(["add", "test/evil-ratchet.test.ts"]);
    runGit(["commit", "-q", "-m", "add escaped backing symlink"]);

    const escBase = collectDocsFromGitRef(fs.realpathSync(repo), "HEAD", false, undefined, true);
    const escBaseInv = escBase.data.findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
    expect(escBaseInv.some((f) => f.mechanicalTokens?.includes("fly deploy"))).toBe(true);
    expect(escBase.data.findings.some((f) => f.code === "SYMLINK_ESCAPE" && f.file === "test/evil-ratchet.test.ts")).toBe(true);
  });

  test("--diff base scan prefetches only evaluated candidate references, never unreferenced or fenced-example files", () => {
    const repo = makeTempDir("gstack-prose-diff-lazy-");
    const runGit = (args: string[]) => {
      const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 15_000 });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
      return (r.stdout ?? "").trim();
    };
    runGit(["init", "-q", "-b", "main"]);
    runGit(["config", "user.name", "Test User"]);
    runGit(["config", "user.email", "test@example.com"]);

    writeFile(
      repo,
      "AGENTS.md",
      [
        "# Rules",
        "- Never pass `--secret-flag` in CI scripts.",
        "- Never run `git push --force` on main; `lib/referenced-guard.ts` rejects it.",
        "",
        "```markdown",
        "Example only: `lib/fenced-only-guard.ts` enforces an example rule.",
        "```",
      ].join("\n") + "\n",
    );
    writeFile(
      repo,
      "test/secret-flag-ratchet.test.ts",
      'import fs from "node:fs";\nconst s = fs.readFileSync("ci.sh", "utf8");\nexpect(s).not.toContain("--secret-flag");\n',
    );
    writeFile(repo, "lib/referenced-guard.ts", 'export function guard() { throw new Error("FORBIDDEN"); }\n');
    writeFile(repo, "lib/fenced-only-guard.ts", 'export function fenced() { throw new Error("EXAMPLE"); }\n');
    writeFile(repo, "templates/unreferenced.tmpl", "unused template content\n" + "x".repeat(600));
    writeFile(repo, "test/helpers/unreferenced.ts", "export const big = " + JSON.stringify("y".repeat(600)) + ";\n");
    writeFile(repo, "lib/unreferenced-guard.ts", "export const guard = " + JSON.stringify("z".repeat(600)) + ";\n");
    runGit(["add", "."]);
    runGit(["commit", "-q", "-m", "base with referenced, fenced-only, and unreferenced paths"]);

    // 1) Small backing byte cap must not trip on unreferenced .tmpl / test/helpers / lib/*guard* files
    const capped = buildProseBill({ repo, diffRef: "HEAD", gate: true, maxBackingBytes: 400 });
    expect(capped.truncated).toBe(false);
    expect(capped.ok).toBe(true);
    expect(capped.diff?.findingsDelta).toEqual({ base: 0, head: 0, delta: 0 });

    // 2) Delete loose git objects for unreferenced and fenced-only files: --diff must never call cat-file on them
    for (const rel of [
      "templates/unreferenced.tmpl",
      "test/helpers/unreferenced.ts",
      "lib/unreferenced-guard.ts",
      "lib/fenced-only-guard.ts",
    ]) {
      const oid = runGit(["rev-parse", `HEAD:${rel}`]);
      const objPath = path.join(repo, ".git", "objects", oid.slice(0, 2), oid.slice(2));
      fs.unlinkSync(objPath);
    }
    const lazyRep = buildProseBill({ repo, diffRef: "HEAD", gate: true });
    expect(lazyRep.truncated).toBe(false);
    expect(lazyRep.ok).toBe(true);
    expect(lazyRep.diff?.findingsDelta).toEqual({ base: 0, head: 0, delta: 0 });
  });
});
