/**
 * Deterministic per-skill context-bill Markdown generator, CI freshness guard,
 * Core-10 pack classification, multi-turn re-read math, and counted-only
 * measured-delta ledger validation.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bunIsolationArgs } from "../lib/bun-isolation";
import {
  buildBill,
  buildContextBillTableData,
  contextBillMain,
  DEFAULT_CORE_SKILLS,
  firstDiffLine,
  loadMeasuredLedger,
  loadSkillPackCatalog,
  normalizeSkillKey,
  PENDING_DELTA_TEXT,
  RE_READ_TURNS,
  renderContextBillMarkdown,
  validateMeasuredLedger,
} from "../lib/context-bill";
import { skillCensus } from "./helpers/skill-census";

const ROOT = path.resolve(import.meta.dir, "..");
const DOC_PATH = path.join(ROOT, "docs", "context-bill.md");
const MEASURED_PATH = path.join(ROOT, "docs", "context-bill-measured.json");

function capture() {
  let buf = "";
  return {
    stream: {
      write(s: string) {
        buf += s;
        return true;
      },
    },
    text: () => buf,
  };
}

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeSkill(root: string, dirName: string, body: string, opts: { fmName?: string; preamble?: string; refFile?: { name: string; content: string } } = {}): void {
  const skillDir = path.join(root, dirName);
  fs.mkdirSync(skillDir, { recursive: true });
  const fmName = opts.fmName ?? dirName;
  const skillMd = `---\nname: ${fmName}\ndescription: Test skill ${dirName}\n---\n${body}`;
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), skillMd, "utf8");
  if (opts.preamble !== undefined) {
    fs.mkdirSync(path.join(skillDir, "sections"), { recursive: true });
    fs.writeFileSync(path.join(skillDir, "sections", "preamble.md"), opts.preamble, "utf8");
  }
  if (opts.refFile) {
    fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
    fs.writeFileSync(path.join(skillDir, "references", opts.refFile.name), opts.refFile.content, "utf8");
  }
}

describe("docs/context-bill.md freshness & determinism", () => {
  const repoBill = buildBill(ROOT);
  const tableData = buildContextBillTableData(repoBill);
  const expectedDoc = renderContextBillMarkdown(repoBill);

  it("docs/context-bill.md matches the generated Markdown output byte-for-byte", () => {
    expect(fs.existsSync(DOC_PATH)).toBe(true);
    const committed = fs.readFileSync(DOC_PATH, "utf8");
    const diff = firstDiffLine(expectedDoc, committed);
    expect(
      diff,
      diff
        ? `docs/context-bill.md drifted at line ${diff.line}. Regenerate with: bun bin/gstack-context-bill --write docs/context-bill.md`
        : undefined,
    ).toBeNull();
  });

  it("is deterministic and embeds no absolute machine path", () => {
    expect(renderContextBillMarkdown(buildBill(ROOT))).toBe(expectedDoc);
    expect(expectedDoc).not.toContain(ROOT);
  });

  it("covers every authored top-level skill from skillCensus with exact Core-10 split and sum parity", () => {
    const census = skillCensus(ROOT);
    expect(tableData.rows.map((r) => r.id).sort()).toEqual([...census.authoredSkills].sort());
    expect(tableData.coreSummary.count).toBe(DEFAULT_CORE_SKILLS.length);
    expect(tableData.coreSummary.count + tableData.optInSummary.count).toBe(tableData.totalSummary.count);
    expect(tableData.coreSummary.passiveBytes + tableData.optInSummary.passiveBytes).toBe(tableData.totalSummary.passiveBytes);
    expect(tableData.coreSummary.passiveTokens + tableData.optInSummary.passiveTokens).toBe(tableData.totalSummary.passiveTokens);
    expect(tableData.coreSummary.invokedBytes + tableData.optInSummary.invokedBytes).toBe(tableData.totalSummary.invokedBytes);
    expect(tableData.coreSummary.invokedTokens + tableData.optInSummary.invokedTokens).toBe(tableData.totalSummary.invokedTokens);
    for (const r of tableData.rows) {
      expect(r.reRead10Tokens).toBe(r.invokedTokens * RE_READ_TURNS[0]);
      expect(r.reRead25Tokens).toBe(r.invokedTokens * RE_READ_TURNS[1]);
    }
    const shipRow = tableData.rows.find((r) => r.id === "ship");
    expect(shipRow?.pack).toBe("core");
    expect(shipRow?.skillName).toBe("gstack-ship");
    expect(shipRow?.displayName).toBe("`/gstack-ship` (`ship`)");
  });

  it("bin/gstack-context-bill --check docs/context-bill.md exits 0 standalone", () => {
    const res = Bun.spawnSync(
      [process.execPath, ...bunIsolationArgs(), path.join(ROOT, "bin", "gstack-context-bill"), "--check", "docs/context-bill.md"],
      { cwd: ROOT, timeout: 30_000 },
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout.toString()).toContain("CONTEXT_BILL_DOC: ok (docs/context-bill.md,");
  });

  it("docs/README.md links docs/context-bill.md", () => {
    const readme = fs.readFileSync(path.join(ROOT, "docs", "README.md"), "utf8");
    expect(readme).toContain("(context-bill.md)");
  });
});

describe("docs/context-bill-measured.json counted-only ledger", () => {
  it("validates cleanly and references only currently shipped top-level skills", () => {
    const { ledger } = loadMeasuredLedger(ROOT);
    expect(ledger).not.toBeNull();
    const raw = JSON.parse(fs.readFileSync(MEASURED_PATH, "utf8"));
    expect(validateMeasuredLedger(raw)).toEqual([]);

    const shipped = new Set(skillCensus(ROOT).authoredSkills.map(normalizeSkillKey));
    for (const key of Object.keys(ledger!.skills)) {
      expect(shipped.has(normalizeSkillKey(key)), `orphan ledger key: ${key}`).toBe(true);
    }

    const review = ledger!.skills.review;
    expect(review?.status).toBe("counted");
    if (review?.status === "counted") {
      expect(review.delta).toContain("+22.6pp");
      expect(review.delta).toContain("8.9x");
      expect(review.caveat).toContain("41/42");
      expect(review.caveat).toContain("#458");
      expect(review.caveat).toContain("Gemini 4 Neon");
    }

    const ceo = ledger!.skills["plan-ceo-review"];
    expect(ceo?.status).toBe("counted");
    if (ceo?.status === "counted") {
      expect(ceo.delta).toContain("+0.0pp");
      expect(ceo.source_label).toBe("gstack-evals#402");
    }

    expect(ledger!.skills["plan-eng-review"]?.status).toBe("pending");
    expect(ledger!.skills.autoplan?.status).toBe("pending");
  });

  it("rejects uncounted quick-look markers, non-https links, missing caveats, and duplicate aliases", () => {
    const bad = {
      schema_version: 1,
      note: "test",
      baseline_model: "claude-opus-5-5",
      skills: {
        review: {
          status: "counted",
          delta: "synthetic uncounted marker",
          model: "claude-opus-5-5",
          suite: "synthetic quick-look fixture",
          source_label: "local",
          source_url: "http://insecure.example/1",
          caveat: "",
        },
        ship: {
          status: "pending",
          reason: "waiting",
          source_label: "eval#1",
          source_url: "https://github.com/garrytan/gstack-evals/pull/1",
        },
        "gstack-ship": {
          status: "pending",
          reason: "duplicate",
          source_label: "eval#1",
          source_url: "https://github.com/garrytan/gstack-evals/pull/1",
        },
      },
    };
    const errors = validateMeasuredLedger(bad);
    expect(errors.some((e) => e.includes("forbidden uncounted-run marker"))).toBe(true);
    expect(errors.some((e) => e.includes("public https:// URL"))).toBe(true);
    expect(errors.some((e) => e.includes("skills.review.caveat"))).toBe(true);
    expect(errors.some((e) => e.includes("duplicates canonical skill"))).toBe(true);
  });
});

describe("forced preamble detection, packs manifest, and CLI workflows", () => {
  it("bills forced sections/preamble.md into invoked body without altering eagerBytes, and ignores fenced examples", () => {
    withTempDir("context-bill-preamble-", (tmp) => {
      writeSkill(
        tmp,
        "review",
        "## Shared preamble\n!`~/.claude/skills/gstack/bin/gstack-skill-load preamble ~/.claude/skills/gstack/review/sections/preamble.md`\nBody text.\n",
        { preamble: "# gstack shared preamble 1234567890ab\n" + "word ".repeat(400) },
      );
      writeSkill(
        tmp,
        "careful",
        "## Example\n```bash\nRead sections/preamble.md\n```\n| File | Note |\n| --- | --- |\n| Read sections/preamble.md | doc |\n",
        { preamble: "ignored because never loaded\n" },
      );
      writeSkill(
        tmp,
        "alpha",
        "Load `references/core.md` for every invocation.\n",
        { refFile: { name: "core.md", content: "Ref body ".repeat(80) } },
      );

      const bill = buildBill(tmp);
      const review = bill.skills.find((s) => s.name === "review")!;
      const careful = bill.skills.find((s) => s.name === "careful")!;
      const alpha = bill.skills.find((s) => s.name === "alpha")!;

      expect(review.forcedPreamble).not.toBeNull();
      expect(review.forcedPreamble!.bytes).toBeGreaterThan(1500);
      expect(review.eagerBytes).toBe(review.skillMdBytes);
      expect(review.invokedBytes).toBe(review.eagerBytes + review.forcedPreamble!.bytes);

      expect(careful.forcedPreamble).toBeNull();
      expect(careful.invokedBytes).toBe(careful.eagerBytes);

      expect(alpha.forcedRefs).toHaveLength(1);
      expect(alpha.forcedPreamble).toBeNull();
      expect(alpha.invokedBytes).toBe(alpha.skillMdBytes + alpha.forcedRefs[0].bytes);
    });
  });

  it("loads packs/skill-packs.json in object, nested, or array shapes and falls back to Core-10 when absent", () => {
    withTempDir("context-bill-packs-", (tmp) => {
      const fallback = loadSkillPackCatalog(tmp);
      expect(fallback.source).toBe("built-in Core-10 fallback");
      expect(fallback.coreSkills.has("ship")).toBe(true);
      expect(fallback.coreSkills.size).toBe(10);

      const packsDir = path.join(tmp, "packs");
      fs.mkdirSync(packsDir, { recursive: true });
      const manifest = path.join(packsDir, "skill-packs.json");

      fs.writeFileSync(manifest, JSON.stringify({ packs: { core: { skills: ["gstack-ship", "alpha"] } } }));
      const nested = loadSkillPackCatalog(tmp);
      expect(nested.source).toBe("packs/skill-packs.json");
      expect([...nested.coreSkills].sort()).toEqual(["alpha", "ship"]);

      fs.writeFileSync(manifest, JSON.stringify({ packs: [{ name: "core", skills: ["beta"] }] }));
      const arr = loadSkillPackCatalog(tmp);
      expect([...arr.coreSkills]).toEqual(["beta"]);

      fs.writeFileSync(manifest, "{not valid json");
      expect(() => loadSkillPackCatalog(tmp)).toThrow("not valid JSON");
    });
  });

  it("renders identical Markdown with or without a directory symlink alias (Windows parity)", () => {
    withTempDir("context-bill-symlink-md-", (tmp) => {
      writeSkill(tmp, "open-gstack-browser", "Browser body.\n");
      writeSkill(tmp, "review", "Review body.\n");
      const withoutLink = renderContextBillMarkdown(buildBill(tmp));
      try {
        fs.symlinkSync(path.join(tmp, "open-gstack-browser"), path.join(tmp, "connect-chrome"), "dir");
      } catch {
        return; // platform disallows directory symlinks without privilege
      }
      const dataWithLink = buildContextBillTableData(buildBill(tmp));
      expect(dataWithLink.rows.map((r) => r.id).sort()).toEqual(["open-gstack-browser", "review"]);
      expect(dataWithLink.dedupedAliases).toEqual(["connect-chrome -> open-gstack-browser"]);
      expect(renderContextBillMarkdown(buildBill(tmp))).toBe(withoutLink);
    });
  });

  it("supports --write, --check (including CRLF tolerance and drift failure), --markdown, and flag errors", async () => {
    await withTempDirAsync("context-bill-cli-md-", async (tmp) => {
      writeSkill(tmp, "review", "Review skill body text.\n");
      writeSkill(tmp, "custom-skill", "Opt-in skill body.\n");
      const outFile = path.join(tmp, "out", "context-bill.md");

      const wOut = capture();
      const wErr = capture();
      expect(await contextBillMain([tmp, "--write", outFile], { stdout: wOut.stream, stderr: wErr.stream })).toBe(0);
      expect(wOut.text()).toContain("CONTEXT_BILL_DOC: wrote");
      expect(fs.existsSync(outFile)).toBe(true);

      const cOut = capture();
      const cErr = capture();
      expect(await contextBillMain([tmp, "--check", outFile], { stdout: cOut.stream, stderr: cErr.stream })).toBe(0);
      expect(cOut.text()).toContain("CONTEXT_BILL_DOC: ok");

      // CRLF line endings still pass --check.
      const lfContent = fs.readFileSync(outFile, "utf8");
      fs.writeFileSync(outFile, lfContent.replace(/\n/g, "\r\n"), "utf8");
      const crlfOut = capture();
      expect(await contextBillMain([tmp, "--check", outFile], { stdout: crlfOut.stream, stderr: capture().stream })).toBe(0);

      // Drift exits 1 with line number and fix command.
      const drifted = lfContent.replace("# Per-skill context bill", "# Drifted context bill");
      expect(drifted).not.toBe(lfContent);
      fs.writeFileSync(outFile, drifted, "utf8");
      const dErr = capture();
      expect(await contextBillMain([tmp, "--check", outFile], { stdout: capture().stream, stderr: dErr.stream })).toBe(1);
      expect(dErr.text()).toContain("CONTEXT_BILL_DOC: stale");
      expect(dErr.text()).toContain("line 1");
      expect(dErr.text()).toContain("--write");

      // Missing target exits 1.
      const mErr = capture();
      expect(await contextBillMain([tmp, "--check", path.join(tmp, "missing.md")], { stdout: capture().stream, stderr: mErr.stream })).toBe(1);
      expect(mErr.text()).toContain("CONTEXT_BILL_DOC: missing");

      // --markdown outputs pending counted run when no ledger is present.
      const mdOut = capture();
      expect(await contextBillMain([tmp, "--markdown"], { stdout: mdOut.stream, stderr: capture().stream })).toBe(0);
      expect(mdOut.text()).toContain(PENDING_DELTA_TEXT);
      expect(mdOut.text()).toContain("| `/review` | core |");
      expect(mdOut.text()).toContain("| `/custom-skill` | opt-in |");

      // Conflicting / incomplete flags return usage error (exit 2).
      expect(await contextBillMain([tmp, "--write", outFile, "--check", outFile], { stdout: capture().stream, stderr: capture().stream })).toBe(2);
      expect(await contextBillMain([tmp, "--markdown", "--json"], { stdout: capture().stream, stderr: capture().stream })).toBe(2);
      expect(await contextBillMain([tmp, "--write", outFile, "--skill", "review"], { stdout: capture().stream, stderr: capture().stream })).toBe(2);
      expect(await contextBillMain([tmp, "--packs", "x.json"], { stdout: capture().stream, stderr: capture().stream })).toBe(2);
      expect(await contextBillMain([tmp, "--write"], { stdout: capture().stream, stderr: capture().stream })).toBe(2);
    });
  });

  it("combines --exact with --markdown to drop estimate tildes and price preamble via count_tokens", async () => {
    await withTempDirAsync("context-bill-exact-md-", async (tmp) => {
      const egressHome = path.join(tmp, "home");
      fs.mkdirSync(egressHome, { recursive: true });
      const tree = path.join(tmp, "skills");
      writeSkill(
        tree,
        "review",
        "## Shared preamble\n!`bin/gstack-skill-load preamble review/sections/preamble.md`\nExact test body.\n",
        { preamble: "# gstack shared preamble aabbccddeeff\nExact preamble content.\n" },
      );
      const fakeFetch: typeof globalThis.fetch = (async (_url, init) => {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> };
        const content = payload.messages[0]?.content ?? "";
        // Envelope = 10; 1-char "x" returns 11 so envelope = 10.
        const tokens = content === "x" ? 11 : 10 + content.length;
        return new Response(JSON.stringify({ input_tokens: tokens }), { status: 200 });
      }) as typeof globalThis.fetch;

      const out = capture();
      const err = capture();
      const code = await contextBillMain([tree, "--markdown", "--exact"], {
        stdout: out.stream,
        stderr: err.stream,
        apiKey: "test-key",
        fetchImpl: fakeFetch,
        egressHome,
      });
      expect(code).toBe(0);
      const skillText = fs.readFileSync(path.join(tree, "review", "SKILL.md"), "utf8");
      const preambleText = fs.readFileSync(path.join(tree, "review", "sections", "preamble.md"), "utf8");
      const expectedInvoked = skillText.length + preambleText.length;
      const fmt = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
      expect(out.text()).toContain("**Token mode:** Exact (count_tokens (");
      expect(out.text()).toContain(`(${fmt(expectedInvoked)} tok)`);
      expect(out.text()).toContain(`| ${fmt(expectedInvoked * 10)} tok | ${fmt(expectedInvoked * 25)} tok |`);
      // No estimate tilde on token cells in exact mode.
      expect(out.text()).not.toMatch(/\(~[0-9,]+ tok\)/);
      expect(out.text()).not.toMatch(/\| ~[0-9,]+ tok \|/);
    });
  });
});
