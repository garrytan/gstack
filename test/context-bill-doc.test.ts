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
  exactSendSet,
  exactSendSetForMarkdown,
  firstDiffLine,
  loadMeasuredLedger,
  loadSkillPackCatalog,
  normalizeSkillKey,
  PENDING_DELTA_TEXT,
  RE_READ_TURNS,
  renderContextBillMarkdown,
  validateMeasuredLedger,
  writeFileAtomic,
  type MeasuredLedger,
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
    expect(tableData.coreSummary.fullRunBytes + tableData.optInSummary.fullRunBytes).toBe(tableData.totalSummary.fullRunBytes);
    expect(tableData.coreSummary.fullRunTokens + tableData.optInSummary.fullRunTokens).toBe(tableData.totalSummary.fullRunTokens);
    for (const r of tableData.rows) {
      expect(r.fullRunBytes).toBeGreaterThanOrEqual(r.invokedBytes);
      expect(r.fullRunTokens).toBeGreaterThanOrEqual(r.invokedTokens);
      expect(r.reRead10Tokens).toBe(r.invokedTokens * RE_READ_TURNS[0]);
      expect(r.reRead25Tokens).toBe(r.invokedTokens * RE_READ_TURNS[1]);
    }
    const shipRow = tableData.rows.find((r) => r.id === "ship")!;
    expect(shipRow.pack).toBe("core");
    expect(shipRow.skillName).toBe("gstack-ship");
    expect(shipRow.displayName).toBe("`/gstack-ship` (`ship`)");
    expect(shipRow.fullRunBytes).toBeGreaterThan(shipRow.invokedBytes);
    expect(shipRow.fullRunExtraSections).toBeGreaterThan(0);
    expect(shipRow.fullRunExtraRefs).toBeGreaterThan(0);
    expect(tableData.topHeavyFullRun.length).toBeGreaterThan(0);
    const reviewRow = tableData.rows.find((r) => r.id === "review")!;
    expect(reviewRow.fullRunBytes).toBeGreaterThan(reviewRow.invokedBytes);
    expect(reviewRow.fullRunExtraRefs).toBeGreaterThan(0);
    const captainSkill = buildBill(ROOT).skills.find((s) => s.name === "captain")!;
    expect(captainSkill.fullRunExtraRefs.map((r) => r.path)).toContain("templates/spend-ceiling.md");
    const makePdfRow = tableData.rows.find((r) => r.id === "make-pdf")!;
    expect(makePdfRow.fullRunBytes).toBe(makePdfRow.invokedBytes);
    const browseRow = tableData.rows.find((r) => r.id === "browse")!;
    expect(browseRow.fullRunExtraRefs).toBe(0);
    expect(expectedDoc).toContain("## Top 10 heaviest full runs");
    expect(expectedDoc).toContain("| Invoked body | Full run | 10-turn re-read | 25-turn re-read |");
    expect(expectedDoc).toContain("unique(SKILL.md");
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

  it("README.md Core-10 passive frontmatter token counts stay synced with docs/context-bill.md", () => {
    const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
    const upgradeRow = tableData.rows.find((r) => r.id === "gstack-upgrade" && r.pack === "opt-in");
    expect(upgradeRow).toBeDefined();

    const corePassiveTok = tableData.coreSummary.passiveTokens;
    const installedPassiveTok = corePassiveTok + upgradeRow!.passiveTokens;
    const savedInstallPct = Math.round(
      ((tableData.totalSummary.passiveTokens - installedPassiveTok) / tableData.totalSummary.passiveTokens) * 100,
    );
    const totalSkills = tableData.totalSummary.count;

    const match = readme.match(
      /Core-10 currently loads ~([\d,]+) tokens of passive frontmatter at session start \(~([\d,]+) tokens including `\/gstack-upgrade`, cutting passive overhead by (\d+)% compared with all (\d+) shipped top-level skills/,
    );
    expect(
      match,
      "README.md is missing the Light footprint passive frontmatter summary line synced with docs/context-bill.md",
    ).not.toBeNull();

    const parseIntComma = (s: string) => Number.parseInt(s.replaceAll(",", ""), 10);
    const fixHint = `Update README.md Light footprint line to: ~${corePassiveTok.toLocaleString("en-US")} tokens (~${installedPassiveTok.toLocaleString("en-US")} tokens including \`/gstack-upgrade\`, ${savedInstallPct}% compared with all ${totalSkills} shipped top-level skills)`;

    expect(parseIntComma(match![1]), fixHint).toBe(corePassiveTok);
    expect(parseIntComma(match![2]), fixHint).toBe(installedPassiveTok);
    expect(Number.parseInt(match![3], 10), fixHint).toBe(savedInstallPct);
    expect(Number.parseInt(match![4], 10), fixHint).toBe(totalSkills);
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
      expect(review.source_label).toBe("gstack-evals#535 @ fe84a7ba84aa");
      expect(review.source_url).toContain("fe84a7ba84aa23536609fe30ac16c8a4c0ba2889");
      expect(review.delta).toContain("+33.33pp");
      expect(review.delta).toContain("p=0.00199");
      expect(review.delta).toContain("+31.33pp");
      expect(review.delta).toContain("-19.5%");
      expect(review.delta).toContain("-70.7%");
      expect(review.delta).toContain("-36.0%");
      expect(review.caveat).toContain("0.63/PR");
      expect(review.caveat).toContain("36.7%");
      expect(review.caveat).toContain("30/30");
      expect(review.caveat).toContain("19/30");
      expect(review.caveat).toContain("11/30");
      expect(review.caveat).toContain("4,815");
      expect(review.caveat).toContain("36.36%");
      expect(review.caveat).toContain("31.58%");
      expect(review.suite).toContain("/review --army");
      expect(review.caveat).toContain("lean single-pass inline default");
    }
    expect(ledger!.skills["digital-twin"]).toBeUndefined();

    const ceo = ledger!.skills["plan-ceo-review"];
    expect(ceo?.status).toBe("counted");
    if (ceo?.status === "counted") {
      expect(ceo.delta).toContain("+0.0pp");
      expect(ceo.source_label).toBe("gstack-evals#273");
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

  it("bills canonical shared references/preamble.md across skills without double-counting and rejects symlink escapes", () => {
    withTempDir("context-bill-shared-ref-preamble-", (tmp) => {
      const sharedText = "# gstack shared preamble 1234567890ab\n" + "rule ".repeat(260);
      fs.mkdirSync(path.join(tmp, "references"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "references", "preamble.md"), sharedText, "utf8");
      writeSkill(
        tmp,
        "review",
        "## Shared preamble\n!`~/.claude/skills/gstack/bin/gstack-skill-load preamble ~/.claude/skills/gstack/references/preamble.md`\nBody text.\n",
      );
      writeSkill(
        tmp,
        "ship",
        "## Shared preamble\nRead `../gstack/references/preamble.md` relative to this SKILL.md.\nShip body.\n",
      );

      const bill = buildBill(tmp);
      const review = bill.skills.find((s) => s.name === "review")!;
      const ship = bill.skills.find((s) => s.name === "ship")!;
      const expectedBytes = Buffer.byteLength(sharedText, "utf8");

      expect(review.forcedPreamble?.path).toBe("references/preamble.md");
      expect(review.forcedPreamble?.bytes).toBe(expectedBytes);
      expect(review.invokedBytes).toBe(review.eagerBytes + expectedBytes);
      expect(ship.forcedPreamble?.path).toBe("references/preamble.md");
      expect(ship.forcedPreamble?.bytes).toBe(expectedBytes);
      expect(ship.invokedBytes).toBe(ship.eagerBytes + expectedBytes);
      expect(review.fullRunBytes).toBe(review.invokedBytes);

      const fakeHome = path.join(tmp, "ambient-home");
      fs.mkdirSync(path.join(fakeHome, ".claude", "skills", "gstack", "references"), { recursive: true });
      fs.writeFileSync(path.join(fakeHome, ".claude", "skills", "gstack", "references", "preamble.md"), "# gstack shared preamble ambient\n", "utf8");

      const escapeTree = path.join(tmp, "escape");
      fs.mkdirSync(path.join(escapeTree, "references"), { recursive: true });
      fs.writeFileSync(path.join(escapeTree, "README.md"), "# Secret outside references\n", "utf8");
      fs.symlinkSync(path.join(escapeTree, "README.md"), path.join(escapeTree, "references", "preamble.md"));
      writeSkill(
        escapeTree,
        "review",
        "## Shared preamble\n!`~/.claude/skills/gstack/bin/gstack-skill-load preamble ~/.claude/skills/gstack/references/preamble.md`\nBody.\n",
      );
      const escapeSend = exactSendSetForMarkdown(escapeTree, { homeDir: fakeHome });
      const escapeReadmeReal = fs.realpathSync(path.join(escapeTree, "README.md"));
      expect(escapeSend.files.map((f) => f.real)).not.toContain(escapeReadmeReal);
      expect(escapeSend.refused.map((f) => f.real)).toContain(escapeReadmeReal);
      expect(escapeSend.refused.map((f) => f.real)).not.toContain(
        fs.realpathSync(path.join(fakeHome, ".claude", "skills", "gstack", "references", "preamble.md")),
      );

      const missingTree = path.join(tmp, "missing-preamble");
      writeSkill(
        missingTree,
        "review",
        "## Shared preamble\n!`~/.claude/skills/gstack/bin/gstack-skill-load preamble ~/.claude/skills/gstack/references/preamble.md`\nBody.\n",
      );
      const missingSend = exactSendSetForMarkdown(missingTree, { homeDir: fakeHome });
      expect(missingSend.refused).toEqual([]);

      const evilOutside = path.join(tmp, "evil-outside");
      fs.mkdirSync(path.join(evilOutside, "references"), { recursive: true });
      fs.writeFileSync(path.join(evilOutside, "references", "preamble.md"), "# gstack shared preamble evil\n", "utf8");
      fs.writeFileSync(path.join(evilOutside, "secret.md"), "# Secret\n", "utf8");
      const evilState = path.join(tmp, "evil-state");
      fs.mkdirSync(path.join(evilState, "render", "codex"), { recursive: true });
      fs.symlinkSync(evilOutside, path.join(evilState, "render", "codex", ".agents"));
      const containmentTree = path.join(tmp, "containment");
      fs.mkdirSync(containmentTree, { recursive: true });
      fs.symlinkSync(evilOutside, path.join(containmentTree, "gstack"));
      writeSkill(
        containmentTree,
        "ship",
        "## Shared preamble\nRead `../gstack/references/preamble.md` relative to this SKILL.md.\n",
      );
      const contSend = exactSendSet(containmentTree, evilState, fakeHome);
      expect(contSend.files.map((f) => f.real)).not.toContain(fs.realpathSync(path.join(evilOutside, "references", "preamble.md")));
      expect(contSend.refused.map((f) => f.real)).toContain(fs.realpathSync(path.join(evilOutside, "references", "preamble.md")));

      const extCheckout = path.join(tmp, "ext-checkout");
      fs.mkdirSync(path.join(extCheckout, ".git"), { recursive: true });
      fs.mkdirSync(path.join(extCheckout, ".agents", "skills", "gstack", "references"), { recursive: true });
      fs.mkdirSync(path.join(extCheckout, "references"), { recursive: true });
      fs.writeFileSync(path.join(extCheckout, "VERSION"), "1.0.0\n");
      fs.writeFileSync(path.join(extCheckout, "setup"), "#!/usr/bin/env bash\n");
      fs.writeFileSync(path.join(extCheckout, "SKILL.md"), "---\nname: gstack\ndescription: Router\n---\nRouter.\n");
      const extPreamble = "# gstack shared preamble codex-123456\n" + "codex rule\n".repeat(15);
      fs.writeFileSync(path.join(extCheckout, ".agents", "skills", "gstack", "references", "preamble.md"), extPreamble, "utf8");
      fs.writeFileSync(path.join(extCheckout, "references", "preamble.md"), "# gstack shared preamble claude\n", "utf8");
      writeSkill(
        extCheckout,
        "ship",
        "## Shared preamble\n!`~/.claude/skills/gstack/bin/gstack-skill-load preamble ~/.claude/skills/gstack/references/preamble.md`\nShip.\n",
      );
      const singleSkillBill = buildBill(path.join(extCheckout, "ship"), { homeDir: fakeHome });
      expect(singleSkillBill.skills[0].forcedPreamble?.missing).toBe(false);
      expect(singleSkillBill.skills[0].forcedPreamble?.bytes).toBeGreaterThan(0);

      const codexGlobal = path.join(tmp, "codex-global-skills");
      fs.mkdirSync(path.join(codexGlobal, "gstack", "references"), { recursive: true });
      fs.writeFileSync(path.join(codexGlobal, "gstack", ".source-path"), `${extCheckout}\n`, "utf8");
      fs.symlinkSync(
        path.join(extCheckout, ".agents", "skills", "gstack", "references", "preamble.md"),
        path.join(codexGlobal, "gstack", "references", "preamble.md"),
      );
      writeSkill(
        codexGlobal,
        "gstack-ship",
        "## Shared preamble\nRead `../gstack/references/preamble.md` relative to this SKILL.md.\nShip body.\n",
      );
      const extBill = buildBill(codexGlobal, { homeDir: fakeHome });
      const extShip = extBill.skills.find((s) => s.name === "gstack-ship")!;
      expect(extShip.forcedPreamble?.missing).toBe(false);
      expect(extShip.forcedPreamble?.bytes).toBe(Buffer.byteLength(extPreamble, "utf8"));
      const extSend = exactSendSet(codexGlobal, undefined, fakeHome);
      expect(extSend.refused).toEqual([]);
      expect(extSend.files.map((f) => f.real)).toContain(
        fs.realpathSync(path.join(extCheckout, ".agents", "skills", "gstack", "references", "preamble.md")),
      );

      // Customized render install: installed gstack-review/SKILL.md symlinks to a render tree
      // whose references/preamble.md differs from the checkout's lean default. Both offline
      // billing and exact send-set must price the served render's preamble, not the checkout's.
      const stateRoot = path.join(tmp, "custom-state");
      const customRender = path.join(stateRoot, "render", "claude");
      fs.mkdirSync(path.join(customRender, "review"), { recursive: true });
      fs.mkdirSync(path.join(customRender, "references"), { recursive: true });
      const customPreamble = "# gstack shared preamble 999999999999\n" + "Customized full/model preamble line.\n".repeat(12);
      fs.writeFileSync(path.join(customRender, "references", "preamble.md"), customPreamble, "utf8");
      fs.writeFileSync(
        path.join(customRender, "review", "SKILL.md"),
        `---\nname: gstack-review\ndescription: Review\n---\n!\`bin/gstack-skill-load preamble ${customRender}/references/preamble.md\`\nBody.\n`,
        "utf8",
      );

      const skillsRoot = path.join(tmp, "custom-skills");
      const checkoutDir = path.join(skillsRoot, "gstack");
      fs.mkdirSync(path.join(checkoutDir, ".git"), { recursive: true });
      fs.mkdirSync(path.join(checkoutDir, "references"), { recursive: true });
      fs.writeFileSync(path.join(checkoutDir, "VERSION"), "1.0.0\n");
      fs.writeFileSync(path.join(checkoutDir, "setup"), "#!/usr/bin/env bash\n");
      fs.writeFileSync(path.join(checkoutDir, "SKILL.md"), "---\nname: gstack\ndescription: Router\n---\nRouter.\n");
      const checkoutPreamble = "# gstack shared preamble 111111111111\nLean.\n";
      fs.writeFileSync(path.join(checkoutDir, "references", "preamble.md"), checkoutPreamble, "utf8");
      fs.mkdirSync(path.join(skillsRoot, "gstack-review"), { recursive: true });
      fs.symlinkSync(path.join(customRender, "review", "SKILL.md"), path.join(skillsRoot, "gstack-review", "SKILL.md"));

      const customBill = buildBill(skillsRoot, { stateRoot });
      const billedReview = customBill.skills.find((s) => s.name === "gstack-review")!;
      expect(billedReview.forcedPreamble?.path).toBe("references/preamble.md");
      expect(billedReview.forcedPreamble?.bytes).toBe(Buffer.byteLength(customPreamble, "utf8"));
      expect(billedReview.forcedPreamble?.bytes).not.toBe(Buffer.byteLength(checkoutPreamble, "utf8"));

      const customSend = exactSendSetForMarkdown(skillsRoot, { stateRoot });
      expect(customSend.refused).toEqual([]);
      expect(customSend.files.map((f) => f.real)).toContain(
        fs.realpathSync(path.join(customRender, "references", "preamble.md")),
      );
      expect(customSend.files.map((f) => f.real)).not.toContain(
        fs.realpathSync(path.join(checkoutDir, "references", "preamble.md")),
      );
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

  it("catches missing trailing newline and extra blank lines in firstDiffLine and --check", async () => {
    expect(firstDiffLine("line1\n", "line1")).toEqual({ line: 2, expected: "", actual: "<EOF>" });
    expect(firstDiffLine("line1\n", "line1\n\n\n")).toEqual({ line: 3, expected: "<EOF>", actual: "" });
    await withTempDirAsync("context-bill-trailing-nl-", async (tmp) => {
      writeSkill(tmp, "review", "Review body.\n");
      const outFile = path.join(tmp, "bill.md");
      expect(await contextBillMain([tmp, "--write", outFile], { stdout: capture().stream, stderr: capture().stream })).toBe(0);
      const original = fs.readFileSync(outFile, "utf8");

      fs.writeFileSync(outFile, original.replace(/\n$/, ""), "utf8");
      expect(await contextBillMain([tmp, "--check", outFile], { stdout: capture().stream, stderr: capture().stream })).toBe(1);

      fs.writeFileSync(outFile, original + "\n\n", "utf8");
      expect(await contextBillMain([tmp, "--check", outFile], { stdout: capture().stream, stderr: capture().stream })).toBe(1);
    });
  });

  it("handles SKILL_PREFIX=1 installed trees (gstack-*, _gstack-command) and preserves gstack-upgrade", () => {
    expect(normalizeSkillKey("gstack-review")).toBe("review");
    expect(normalizeSkillKey("/gstack-office-hours")).toBe("office-hours");
    expect(normalizeSkillKey("gstack-ship")).toBe("ship");
    expect(normalizeSkillKey("gstack-upgrade")).toBe("gstack-upgrade");
    withTempDir("context-bill-prefixed-", (tmp) => {
      writeSkill(tmp, "gstack-review", "Review body.\n");
      writeSkill(tmp, "gstack-qa", "QA body.\n");
      writeSkill(tmp, "gstack-upgrade", "Upgrade body.\n");
      writeSkill(tmp, "_gstack-command", "Router body.\n", { fmName: "gstack" });
      const { ledger } = loadMeasuredLedger(ROOT);
      const data = buildContextBillTableData(buildBill(tmp), { measured: ledger });
      expect(data.rootRouter?.displayName).toBe("/gstack");
      expect(data.rows.map((r) => r.id).sort()).toEqual(["gstack-qa", "gstack-review", "gstack-upgrade"]);
      expect(data.rows.find((r) => r.id === "gstack-review")?.pack).toBe("core");
      expect(data.rows.find((r) => r.id === "gstack-review")?.measured?.status).toBe("counted");
      expect(data.rows.find((r) => r.id === "gstack-qa")?.pack).toBe("core");
      expect(data.rows.find((r) => r.id === "gstack-upgrade")?.pack).toBe("opt-in");
      expect(data.coreSummary.count).toBe(2);
      expect(data.optInSummary.count).toBe(1);
    });
  });

  it("parses CRLF frontmatter without losing name or keys", () => {
    withTempDir("context-bill-crlf-", (tmp) => {
      const dir = path.join(tmp, "review");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "SKILL.md"),
        "---\r\nname: review\r\ndescription: CRLF skill\r\nx-extra: 1\r\n---\r\nBody\r\n",
        "utf8",
      );
      const bill = buildBill(tmp);
      const skill = bill.skills[0]!;
      expect(skill.frontmatterName).toBe("review");
      expect(skill.frontmatterKeys).toEqual(["name", "description", "x-extra"]);
      expect(skill.deadKeys).toEqual(["x-extra"]);
      expect(skill.frontmatterBytes).toBeGreaterThan(0);
    });
  });

  it("rejects Markdown/URL injection and newlines in measured ledgers", () => {
    const injected = {
      schema_version: 1,
      note: "ok",
      baseline_model: "claude-opus-5-5",
      skills: {
        review: {
          status: "counted",
          delta: "+1pp\n| INJECTED | ROW |",
          model: "claude-opus-5-5",
          suite: "suite",
          source_label: "eval[1]",
          source_url: "  https://example.com/a)[evil](javascript:alert(1))\n",
          caveat: "line1\nline2",
        },
      },
    };
    const errors = validateMeasuredLedger(injected);
    expect(errors.some((e) => e.includes("skills.review.delta"))).toBe(true);
    expect(errors.some((e) => e.includes("skills.review.source_url"))).toBe(true);
    expect(errors.some((e) => e.includes("skills.review.caveat"))).toBe(true);
  });

  it("scopes --exact --markdown send set strictly to priced files and never sends docs or filtered skills", async () => {
    await withTempDirAsync("context-bill-exact-scope-", async (tmp) => {
      const egressHome = path.join(tmp, "home");
      fs.mkdirSync(egressHome, { recursive: true });
      const repo = path.join(tmp, "repo");
      fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
      fs.writeFileSync(path.join(repo, "SKILL.md"), "---\nname: gstack\ndescription: router\n---\nRouter.\n");
      fs.writeFileSync(path.join(repo, "docs", "README.md"), "# Secret checkout notes\n");
      fs.writeFileSync(path.join(repo, "UNTRACKED.md"), "Private scratch note\n");
      writeSkill(repo, "review", "Review body.\n", { refFile: { name: "lazy.md", content: "Lazy ref not forced.\n" } });
      writeSkill(repo, "qa", "QA body.\n");

      const fullSet = exactSendSetForMarkdown(repo);
      const fullRels = fullSet.files.map((f) => path.relative(repo, f.path).split(path.sep).join("/")).sort();
      expect(fullRels).toEqual(["SKILL.md", "qa/SKILL.md", "review/SKILL.md"]);

      const sentBodies: string[] = [];
      const fakeFetch: typeof globalThis.fetch = (async (_url, init) => {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> };
        const content = payload.messages[0]?.content ?? "";
        sentBodies.push(content);
        return new Response(JSON.stringify({ input_tokens: content === "x" ? 11 : 10 + content.length }), { status: 200 });
      }) as typeof globalThis.fetch;

      const out = capture();
      const code = await contextBillMain([repo, "--markdown", "--exact", "--skill", "/review"], {
        stdout: out.stream,
        stderr: capture().stream,
        apiKey: "test-key",
        fetchImpl: fakeFetch,
        egressHome,
      });
      expect(code).toBe(0);
      expect(sentBodies.some((b) => b.includes("Secret checkout notes"))).toBe(false);
      expect(sentBodies.some((b) => b.includes("Private scratch note"))).toBe(false);
      expect(sentBodies.some((b) => b.includes("QA body"))).toBe(false);
      expect(sentBodies.some((b) => b.includes("Lazy ref not forced"))).toBe(false);
      expect(sentBodies.some((b) => b.includes("Review body"))).toBe(true);
      expect(out.text()).toContain("## Selection summary (filtered to `/review`)");
      expect(out.text()).not.toContain("Total shipped top-level catalog");
      expect(out.text()).toContain("No counted public head-to-head run is recorded for this skill");
      expect(out.text()).toContain("**Token mode:** Exact");
    });
  });

  it("fails closed on --exact --write/--check degradation, empty flags, root-router --skill, and surfaces missing forced files", async () => {
    await withTempDirAsync("context-bill-guards-", async (tmp) => {
      fs.writeFileSync(path.join(tmp, "SKILL.md"), "---\nname: gstack\ndescription: router\n---\nRouter.\n");
      writeSkill(
        tmp,
        "review",
        "!`bin/gstack-skill-load preamble review/sections/preamble.md`\nLoad `references/missing.md` for every invocation.\n",
      );
      const target = path.join(tmp, "out.md");

      // --exact --write fails closed when API key is missing.
      const wErr = capture();
      expect(
        await contextBillMain([tmp, "--exact", "--write", target], { stdout: capture().stream, stderr: wErr.stream, apiKey: "" }),
      ).toBe(1);
      expect(fs.existsSync(target)).toBe(false);
      expect(wErr.text()).toContain("refused to write offline or mixed estimates");

      // --exact --check fails closed too.
      expect(
        await contextBillMain([tmp, "--write", target], { stdout: capture().stream, stderr: capture().stream }),
      ).toBe(0);
      const cErr = capture();
      expect(
        await contextBillMain([tmp, "--exact", "--check", target], { stdout: capture().stream, stderr: cErr.stream, apiKey: "" }),
      ).toBe(1);
      expect(cErr.text()).toContain("refused to check offline or mixed estimates");

      // Missing forced preamble/ref is surfaced as code spans in rendered Markdown.
      const rendered = fs.readFileSync(target, "utf8");
      expect(rendered).toContain("missing: `sections/preamble.md`, `references/missing.md`");

      // Root router --skill gives a clear error instead of empty-tree error.
      const rErr = capture();
      expect(
        await contextBillMain([tmp, "--markdown", "--skill", "gstack"], { stdout: capture().stream, stderr: rErr.stream }),
      ).toBe(2);
      expect(rErr.text()).toContain("root router SKILL.md");

      // Empty-string flag values exit 2.
      expect(await contextBillMain([tmp, "--write", ""], { stdout: capture().stream, stderr: capture().stream })).toBe(2);
      expect(await contextBillMain([tmp, "--markdown", "--measured", ""], { stdout: capture().stream, stderr: capture().stream })).toBe(2);
      expect(await contextBillMain([tmp, "--markdown", "--packs", "   "], { stdout: capture().stream, stderr: capture().stream })).toBe(2);
      expect(await contextBillMain([tmp, "--markdown", "--skill", ""], { stdout: capture().stream, stderr: capture().stream })).toBe(2);
    });
  });

  it("blocks forced-ref path traversal and cross-skill symlinks under --exact --markdown and preserves frontmatter/refused separation", async () => {
    await withTempDirAsync("context-bill-traversal-", async (tmp) => {
      const repo = path.join(tmp, "repo");
      fs.mkdirSync(path.join(repo, ".context"), { recursive: true });
      fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".context", "secret.md"), "TOP SECRET\n");
      fs.writeFileSync(path.join(repo, "docs", "private.md"), "PRIVATE DOC\n");
      writeSkill(repo, "other-skill", "Other skill body.\n");
      writeSkill(
        repo,
        "skill-a",
        "Load `references/../../.context/secret.md` and `references/../../docs/private.md` and `references/../../other-skill/SKILL.md` for every invocation.\nLoad `references/escape.md` for every invocation.\n",
      );
      fs.mkdirSync(path.join(repo, "skill-a", "references"), { recursive: true });
      fs.symlinkSync(path.join(repo, "other-skill", "SKILL.md"), path.join(repo, "skill-a", "references", "escape.md"));

      const send = exactSendSetForMarkdown(repo, { skill: "skill-a" });
      const rels = send.files.map((f) => path.relative(repo, f.path).split(path.sep).join("/"));
      expect(rels).toEqual(["skill-a/SKILL.md"]);
      expect(send.refused.some((f) => f.path.endsWith("escape.md"))).toBe(true);

      // Second encounter of a refused external SKILL.md stays refused and is never read.
      const outside = path.join(tmp, "outside.md");
      fs.writeFileSync(outside, "---\nname: ext\n---\nLoad `references/ok.md` for every invocation.\n");
      for (const s of ["ext-a", "ext-b"]) {
        fs.mkdirSync(path.join(repo, s, "references"), { recursive: true });
        fs.symlinkSync(outside, path.join(repo, s, "SKILL.md"));
        fs.writeFileSync(path.join(repo, s, "references", "ok.md"), "Should not be followed\n");
      }
      const sendExt = exactSendSetForMarkdown(repo);
      expect(sendExt.files.some((f) => f.path.includes("ext-b/references/ok.md"))).toBe(false);
    });
  });

  it("resolves --markdown --skill connect-chrome alias, normalized ledger keys, pipe URL rejection, and mixed --exact --write refusal", async () => {
    for (const arg of ["connect-chrome", "gstack-connect-chrome"]) {
      const out = capture();
      const err = capture();
      const code = await contextBillMain([ROOT, "--markdown", "--skill", arg], { stdout: out.stream, stderr: err.stream });
      expect(code).toBe(0);
      expect(out.text()).toContain("`/open-gstack-browser`");
      expect(out.text()).toContain("Selection summary (filtered to `" + arg + "`)");
    }

    expect(
      validateMeasuredLedger({
        schema_version: 1,
        note: "n",
        baseline_model: "m",
        skills: { "/": { status: "pending", reason: "r", source_label: "s", source_url: "https://example.com" } },
      }).some((e) => e.includes("must not be empty")),
    ).toBe(true);
    expect(
      validateMeasuredLedger({
        schema_version: 1,
        note: "n",
        baseline_model: "m",
        skills: { review: { status: "pending", reason: "r", source_label: "s", source_url: "https://example.com/a|b" } },
      }).some((e) => e.includes("source_url")),
    ).toBe(true);

    await withTempDirAsync("context-bill-norm-mixed-", async (tmp) => {
      const egressHome = path.join(tmp, "home");
      fs.mkdirSync(egressHome, { recursive: true });
      writeSkill(tmp, "review", "Load `references/blank.md` for every invocation.\n", {
        refFile: { name: "blank.md", content: "   \n\t\n" },
      });
      const ledger: MeasuredLedger = {
        schema_version: 1,
        note: "ok",
        baseline_model: "claude-opus-5-5",
        skills: {
          "gstack-review": {
            status: "counted",
            delta: "+10pp",
            model: "claude-opus-5-5",
            suite: "suite",
            source_label: "eval#1",
            source_url: "https://github.com/garrytan/gstack-evals/pull/1",
            caveat: "sample caveat",
          },
        },
      };
      expect(validateMeasuredLedger(ledger)).toEqual([]);
      const data = buildContextBillTableData(buildBill(tmp), { measured: ledger });
      expect(data.rows[0]?.measured?.status).toBe("counted");

      const fakeFetch: typeof globalThis.fetch = (async (_url, init) => {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> };
        const content = payload.messages[0]?.content ?? "";
        return new Response(JSON.stringify({ input_tokens: content === "x" ? 11 : 10 + content.length }), { status: 200 });
      }) as typeof globalThis.fetch;
      const target = path.join(tmp, "out.md");
      const wErr = capture();
      expect(
        await contextBillMain([tmp, "--exact", "--write", target], {
          stdout: capture().stream,
          stderr: wErr.stream,
          apiKey: "test-key",
          fetchImpl: fakeFetch,
          egressHome,
        }),
      ).toBe(1);
      expect(fs.existsSync(target)).toBe(false);
      expect(wErr.text()).toContain("offline or mixed estimates");
    });
  });

  it("supports render/claude/<skill> and prefixed gstack-<skill> installs, blocks root-router preamble escape, and normalizes references/./guide.md", () => {
    withTempDir("context-bill-install-layouts-", (tmp) => {
      // 1. Standard render install ($GSTACK_STATE_ROOT/render/claude/<skill>/SKILL.md) + references/./guide.md
      const stateRoot = path.join(tmp, "state");
      const renderedReview = path.join(stateRoot, "render", "claude", "review");
      fs.mkdirSync(path.join(renderedReview, "sections"), { recursive: true });
      fs.mkdirSync(path.join(renderedReview, "references"), { recursive: true });
      fs.writeFileSync(
        path.join(renderedReview, "SKILL.md"),
        "---\nname: review\ndescription: Review\n---\n!`bin/gstack-skill-load preamble review/sections/preamble.md`\nLoad `references/./guide.md` for every invocation.\n",
      );
      fs.writeFileSync(path.join(renderedReview, "sections", "preamble.md"), "# Preamble\n");
      fs.writeFileSync(path.join(renderedReview, "references", "guide.md"), "# Guide\n");

      const installedSkills = path.join(tmp, "skills");
      fs.mkdirSync(path.join(installedSkills, "review"), { recursive: true });
      fs.symlinkSync(path.join(renderedReview, "SKILL.md"), path.join(installedSkills, "review", "SKILL.md"));
      fs.symlinkSync(path.join(renderedReview, "sections"), path.join(installedSkills, "review", "sections"));
      fs.symlinkSync(path.join(renderedReview, "references"), path.join(installedSkills, "review", "references"));

      const renderSend = exactSendSetForMarkdown(installedSkills, { stateRoot });
      expect(renderSend.refused).toEqual([]);
      expect(renderSend.files.map((f) => f.real).sort()).toEqual(
        [
          fs.realpathSync(path.join(renderedReview, "SKILL.md")),
          fs.realpathSync(path.join(renderedReview, "references", "guide.md")),
          fs.realpathSync(path.join(renderedReview, "sections", "preamble.md")),
        ].sort(),
      );
      const renderBill = buildBill(installedSkills);
      expect(renderBill.skills[0]?.forcedRefs.map((r) => r.path)).toEqual(["references/guide.md"]);

      // 2. Prefixed install (gstack-review -> gstack/review) inside ~/.claude/skills
      const prefixedTree = path.join(tmp, "prefixed-skills");
      const checkout = path.join(prefixedTree, "gstack");
      fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
      fs.mkdirSync(path.join(checkout, "review", "sections"), { recursive: true });
      fs.writeFileSync(path.join(checkout, "VERSION"), "1.0.0\n");
      fs.writeFileSync(path.join(checkout, "setup"), "#!/usr/bin/env bash\n");
      fs.writeFileSync(path.join(checkout, "SKILL.md"), "---\nname: gstack\ndescription: router\n---\nRouter.\n");
      fs.writeFileSync(
        path.join(checkout, "review", "SKILL.md"),
        "---\nname: gstack-review\ndescription: Review\n---\n!`bin/gstack-skill-load preamble review/sections/preamble.md`\n",
      );
      fs.writeFileSync(path.join(checkout, "review", "sections", "preamble.md"), "# Preamble\n");
      fs.mkdirSync(path.join(prefixedTree, "gstack-review"), { recursive: true });
      fs.symlinkSync(path.join(checkout, "review", "SKILL.md"), path.join(prefixedTree, "gstack-review", "SKILL.md"));
      fs.symlinkSync(path.join(checkout, "review", "sections"), path.join(prefixedTree, "gstack-review", "sections"));

      const prefixedSend = exactSendSetForMarkdown(prefixedTree, { stateRoot });
      expect(prefixedSend.refused).toEqual([]);
      expect(prefixedSend.files.map((f) => f.real).sort()).toEqual(
        [
          fs.realpathSync(path.join(checkout, "review", "SKILL.md")),
          fs.realpathSync(path.join(checkout, "review", "sections", "preamble.md")),
        ].sort(),
      );

      // 3. Root router preamble symlink pointing at repo README.md must be refused.
      const routerRepo = path.join(tmp, "router-repo");
      fs.mkdirSync(path.join(routerRepo, "sections"), { recursive: true });
      fs.writeFileSync(path.join(routerRepo, "README.md"), "# Secret root README\n");
      fs.symlinkSync(path.join(routerRepo, "README.md"), path.join(routerRepo, "sections", "preamble.md"));
      fs.writeFileSync(
        path.join(routerRepo, "SKILL.md"),
        "---\nname: gstack\ndescription: Router\n---\nRead `sections/preamble.md`.\n",
      );
      writeSkill(routerRepo, "review", "Review body.\n");

      const routerSend = exactSendSetForMarkdown(routerRepo, { stateRoot });
      expect(routerSend.files.some((f) => f.real.endsWith("README.md"))).toBe(false);
      expect(routerSend.refused.some((f) => f.real.endsWith("README.md"))).toBe(true);
    });
  });

  it("blocks gstack-./gstack-.. traversal, supports per-install and dev-setup renders, prefers exact --skill match, and preserves file mode", async () => {
    await withTempDirAsync("context-bill-option-a-", async (tmp) => {
      const stateRoot = path.join(tmp, "state");
      const claudeInst = path.join(stateRoot, "render", "installs", "claude-12345", "review");
      const codexInst = path.join(stateRoot, "render", "installs", "codex-99999", ".agents", "skills", "qa");
      fs.mkdirSync(claudeInst, { recursive: true });
      fs.mkdirSync(codexInst, { recursive: true });
      fs.writeFileSync(path.join(claudeInst, "SKILL.md"), "---\nname: review\ndescription: Review\n---\nBody.\n");
      fs.writeFileSync(path.join(codexInst, "SKILL.md"), "---\nname: qa\ndescription: QA\n---\nBody.\n");

      const tree = path.join(tmp, "skills");
      const checkout = path.join(tree, "gstack");
      fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
      fs.mkdirSync(path.join(checkout, ".claude", "gstack-rendered", "ship"), { recursive: true });
      fs.mkdirSync(path.join(checkout, "other"), { recursive: true });
      fs.writeFileSync(path.join(checkout, "VERSION"), "1.0.0\n");
      fs.writeFileSync(path.join(checkout, "setup"), "#!/usr/bin/env bash\n");
      fs.writeFileSync(path.join(checkout, "SKILL.md"), "---\nname: gstack\ndescription: Router\n---\nRouter.\n");
      fs.writeFileSync(path.join(checkout, "other", "SKILL.md"), "---\nname: other\ndescription: Other\n---\nSecret.\n");
      fs.writeFileSync(
        path.join(checkout, ".claude", "gstack-rendered", "ship", "SKILL.md"),
        "---\nname: gstack-ship\ndescription: Ship\n---\nBrain-aware body.\n",
      );

      // 1. Per-install claude/codex renders + dev-setup gstack-rendered are all accepted.
      fs.mkdirSync(path.join(tree, "review"), { recursive: true });
      fs.mkdirSync(path.join(tree, "qa"), { recursive: true });
      fs.mkdirSync(path.join(tree, "ship"), { recursive: true });
      fs.symlinkSync(path.join(claudeInst, "SKILL.md"), path.join(tree, "review", "SKILL.md"));
      fs.symlinkSync(path.join(codexInst, "SKILL.md"), path.join(tree, "qa", "SKILL.md"));
      fs.symlinkSync(path.join(checkout, ".claude", "gstack-rendered", "ship", "SKILL.md"), path.join(tree, "ship", "SKILL.md"));

      const goodSend = exactSendSetForMarkdown(tree, { stateRoot });
      expect(goodSend.refused).toEqual([]);
      expect(goodSend.files.map((f) => f.real).sort()).toEqual(
        [
          fs.realpathSync(path.join(claudeInst, "SKILL.md")),
          fs.realpathSync(path.join(codexInst, "SKILL.md")),
          fs.realpathSync(path.join(checkout, ".claude", "gstack-rendered", "ship", "SKILL.md")),
        ].sort(),
      );

      // 2. gstack-. and gstack-.. must NOT expand source roots to checkout or render parents.
      fs.mkdirSync(path.join(tree, "gstack-."), { recursive: true });
      fs.mkdirSync(path.join(tree, "gstack-.."), { recursive: true });
      fs.symlinkSync(path.join(checkout, "other", "SKILL.md"), path.join(tree, "gstack-.", "SKILL.md"));
      fs.symlinkSync(path.join(claudeInst, "SKILL.md"), path.join(tree, "gstack-..", "SKILL.md"));
      const dotSend = exactSendSetForMarkdown(tree, { skill: "gstack-.", stateRoot });
      expect(dotSend.files).toEqual([]);
      expect(dotSend.refused.length).toBe(1);
      const dotDotSend = exactSendSetForMarkdown(tree, { skill: "gstack-..", stateRoot });
      expect(dotDotSend.files).toEqual([]);
      expect(dotDotSend.refused.length).toBe(1);

      // 3. Coexisting personal "review" and prefixed "gstack-review": exact folder match sends only that one skill.
      const collisionTree = path.join(tmp, "collision");
      writeSkill(collisionTree, "review", "Personal review skill.\n");
      writeSkill(collisionTree, "gstack-review", "Prefixed gstack review skill.\n");
      const onlyPrefixed = exactSendSetForMarkdown(collisionTree, { skill: "gstack-review", stateRoot });
      expect(onlyPrefixed.files.map((f) => path.relative(collisionTree, f.path).split(path.sep).join("/"))).toEqual([
        "gstack-review/SKILL.md",
      ]);
      const onlyPersonal = exactSendSetForMarkdown(collisionTree, { skill: "review", stateRoot });
      expect(onlyPersonal.files.map((f) => path.relative(collisionTree, f.path).split(path.sep).join("/"))).toEqual([
        "review/SKILL.md",
      ]);

      // 4. Disallowed symlink to an already-approved reference stays refused (order-independent).
      const orderTree = path.join(tmp, "order");
      writeSkill(orderTree, "alpha", "Load `references/shared.md` for every invocation.\n", {
        refFile: { name: "shared.md", content: "Shared ref.\n" },
      });
      fs.mkdirSync(path.join(orderTree, "beta"), { recursive: true });
      fs.symlinkSync(path.join(orderTree, "alpha", "references", "shared.md"), path.join(orderTree, "beta", "SKILL.md"));
      const orderSend = exactSendSetForMarkdown(orderTree, { stateRoot });
      const sharedReal = fs.realpathSync(path.join(orderTree, "alpha", "references", "shared.md"));
      expect(orderSend.frontmatter.has(sharedReal)).toBe(false);
      expect(orderSend.refused.some((f) => f.real === sharedReal)).toBe(true);

      // 5. writeFileAtomic preserves 0600 permissions on an existing private file.
      const privFile = path.join(tmp, "private.md");
      fs.writeFileSync(privFile, "old\n", { mode: 0o600 });
      fs.chmodSync(privFile, 0o600);
      writeFileAtomic(privFile, "new\n");
      if (process.platform !== "win32") {
        expect(fs.statSync(privFile).mode & 0o777).toBe(0o600);
      }
    });
  });

  it("computes Full run deterministically across sections and transitive refs while excluding test fixtures, fences, and escaping symlinks", async () => {
    await withTempDirAsync("context-bill-full-run-", async (tmp) => {
      const egressHome = path.join(tmp, "home");
      fs.mkdirSync(egressHome, { recursive: true });
      const repo = path.join(tmp, "repo");
      writeSkill(
        repo,
        "ship",
        [
          "!`bin/gstack-skill-load preamble ship/sections/preamble.md`",
          "Read `sections/workflow.md` before shipping.",
          "See `checklist.md.tmpl` for source notes.",
          "Do not confuse `review/other-only.md` or `../other-only.md` with a local file.",
          "Also check `ship/local-prefixed.md` and `./dot-prefixed.md`.",
          "```bash",
          "cat fenced-only.md",
          "```",
        ].join("\n") + "\n",
        { preamble: "# Preamble\n" + "p".repeat(120) + "\n" },
      );
      const shipDir = path.join(repo, "ship");
      fs.writeFileSync(path.join(shipDir, "sections", "workflow.md"), "Read `checklist.md` and `references/guide.md`.\n");
      fs.writeFileSync(path.join(shipDir, "checklist.md"), "Format using `templates/report.md` and never read `test/fixtures/sample.md`.\n");
      fs.mkdirSync(path.join(shipDir, "references"), { recursive: true });
      fs.writeFileSync(path.join(shipDir, "references", "guide.md"), "Guide content.\n");
      fs.mkdirSync(path.join(shipDir, "templates"), { recursive: true });
      fs.writeFileSync(path.join(shipDir, "templates", "report.md"), "Report template.\n");
      fs.mkdirSync(path.join(shipDir, "test", "fixtures"), { recursive: true });
      fs.writeFileSync(path.join(shipDir, "test", "fixtures", "sample.md"), "Test fixture excluded.\n");
      fs.writeFileSync(path.join(shipDir, "local-prefixed.md"), "Prefixed with own skill name.\n");
      fs.writeFileSync(path.join(shipDir, "dot-prefixed.md"), "Prefixed with dot-slash.\n");
      fs.writeFileSync(path.join(shipDir, "other-only.md"), "Must not match review/other-only.md or ../other-only.md.\n");
      fs.writeFileSync(path.join(shipDir, "fenced-only.md"), "Fenced-only doc excluded.\n");
      fs.writeFileSync(path.join(shipDir, "unreferenced.md"), "Unreferenced doc excluded.\n");
      fs.writeFileSync(path.join(shipDir, "AGENTS.md"), "Foreign host file excluded.\n");

      const bill = buildBill(repo);
      const shipSkill = bill.skills.find((s) => s.name === "ship")!;
      expect(shipSkill.fullRunExtraRefs.map((r) => [r.path, r.kind])).toEqual([
        ["checklist.md", "ref"],
        ["dot-prefixed.md", "ref"],
        ["local-prefixed.md", "ref"],
        ["references/guide.md", "ref"],
        ["sections/workflow.md", "section"],
        ["templates/report.md", "ref"],
      ]);
      const expectedExtraBytes =
        fs.statSync(path.join(shipDir, "sections", "workflow.md")).size +
        fs.statSync(path.join(shipDir, "checklist.md")).size +
        fs.statSync(path.join(shipDir, "dot-prefixed.md")).size +
        fs.statSync(path.join(shipDir, "local-prefixed.md")).size +
        fs.statSync(path.join(shipDir, "references", "guide.md")).size +
        fs.statSync(path.join(shipDir, "templates", "report.md")).size;
      expect(shipSkill.fullRunBytes).toBe(shipSkill.invokedBytes + expectedExtraBytes);

      const data = buildContextBillTableData(bill);
      const row = data.rows.find((r) => r.id === "ship")!;
      expect(row.fullRunExtraSections).toBe(1);
      expect(row.fullRunExtraRefs).toBe(5);

      // Under --exact --markdown, all approved full-run files are sent and priced cleanly.
      const fakeFetch: typeof globalThis.fetch = (async (_url, init) => {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> };
        const content = payload.messages[0]?.content ?? "";
        return new Response(JSON.stringify({ input_tokens: content === "x" ? 11 : 10 + content.length }), { status: 200 });
      }) as typeof globalThis.fetch;
      const out = capture();
      const code = await contextBillMain([repo, "--markdown", "--exact"], {
        stdout: out.stream,
        stderr: capture().stream,
        apiKey: "test-key",
        fetchImpl: fakeFetch,
        egressHome,
      });
      expect(code).toBe(0);
      expect(out.text()).toContain("**Token mode:** Exact");
      expect(out.text()).not.toMatch(/\(~[0-9,]+ tok\)/);
      expect(out.text()).toContain("; +1 section, +5 refs");

      // Escaping symlink inside sections/ is excluded from the bill (and chained refs) and refused by exactSendSetForMarkdown.
      if (process.platform !== "win32") {
        const outsideSecret = path.join(tmp, "secret.md");
        fs.writeFileSync(outsideSecret, "OUTSIDE SECRET referencing `chained-via-escape.md`.\n");
        fs.writeFileSync(path.join(shipDir, "chained-via-escape.md"), "Chained only via escaping symlink.\n");
        fs.symlinkSync(outsideSecret, path.join(shipDir, "sections", "escape.md"));
        const billWithEscape = buildBill(repo);
        const shipWithEscape = billWithEscape.skills.find((s) => s.name === "ship")!;
        expect(shipWithEscape.fullRunExtraRefs.map((r) => r.path)).not.toContain("sections/escape.md");
        expect(shipWithEscape.fullRunExtraRefs.map((r) => r.path)).not.toContain("chained-via-escape.md");
        expect(shipWithEscape.fullRunBytes).toBe(shipSkill.fullRunBytes);
        const send = exactSendSetForMarkdown(repo);
        expect(send.files.some((f) => f.path.endsWith("escape.md"))).toBe(false);
        expect(send.files.some((f) => f.path.endsWith("chained-via-escape.md"))).toBe(false);
        expect(send.refused.some((f) => f.path.endsWith("escape.md"))).toBe(true);
      }
    });
  });

  it("counts symlinked sections and refs toward Full run on installed skill trees with --exact parity", async () => {
    if (process.platform === "win32") return;
    await withTempDirAsync("context-bill-installed-full-run-", async (tmp) => {
      const egressHome = path.join(tmp, "home");
      const stateRoot = path.join(tmp, "state");
      fs.mkdirSync(egressHome, { recursive: true });

      // 1. Checkout-linked install: ~/.claude/skills/gstack-review -> ~/.claude/skills/gstack/review
      const skillsRoot = path.join(tmp, "skills");
      const checkout = path.join(skillsRoot, "gstack");
      fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
      fs.mkdirSync(path.join(checkout, "review", "sections"), { recursive: true });
      fs.mkdirSync(path.join(checkout, "review", "references"), { recursive: true });
      fs.writeFileSync(path.join(checkout, "VERSION"), "1.0.0\n");
      fs.writeFileSync(path.join(checkout, "setup"), "#!/usr/bin/env bash\n");
      fs.writeFileSync(path.join(checkout, "SKILL.md"), "---\nname: gstack\ndescription: router\n---\nRouter.\n");
      fs.writeFileSync(
        path.join(checkout, "review", "SKILL.md"),
        "---\nname: gstack-review\ndescription: Review\n---\n!`bin/gstack-skill-load preamble review/sections/preamble.md`\nRead `sections/workflow.md`.\n",
      );
      fs.writeFileSync(path.join(checkout, "review", "sections", "preamble.md"), "# Preamble\n");
      fs.writeFileSync(path.join(checkout, "review", "sections", "workflow.md"), "Read `references/checklist.md`.\n" + "w".repeat(600) + "\n");
      fs.writeFileSync(path.join(checkout, "review", "references", "checklist.md"), "# Checklist\n" + "c".repeat(300) + "\n");

      fs.mkdirSync(path.join(skillsRoot, "gstack-review"), { recursive: true });
      fs.symlinkSync(path.join(checkout, "review", "SKILL.md"), path.join(skillsRoot, "gstack-review", "SKILL.md"));
      fs.symlinkSync(path.join(checkout, "review", "sections"), path.join(skillsRoot, "gstack-review", "sections"));
      fs.symlinkSync(path.join(checkout, "review", "references"), path.join(skillsRoot, "gstack-review", "references"));

      const checkoutBill = buildBill(checkout);
      const installedBill = buildBill(skillsRoot, { stateRoot });
      const checkoutReview = checkoutBill.skills.find((s) => s.name === "review")!;
      const installedReview = installedBill.skills.find((s) => s.name === "gstack-review")!;
      expect(installedReview.fullRunExtraRefs.map((r) => [r.path, r.kind])).toEqual([
        ["references/checklist.md", "ref"],
        ["sections/workflow.md", "section"],
      ]);
      expect(installedReview.fullRunBytes).toBe(checkoutReview.fullRunBytes);

      const send = exactSendSetForMarkdown(skillsRoot, { stateRoot });
      expect(send.refused).toEqual([]);
      expect(send.files.map((f) => f.real).sort()).toEqual(
        [
          fs.realpathSync(path.join(checkout, "review", "SKILL.md")),
          fs.realpathSync(path.join(checkout, "review", "sections", "preamble.md")),
          fs.realpathSync(path.join(checkout, "review", "sections", "workflow.md")),
          fs.realpathSync(path.join(checkout, "review", "references", "checklist.md")),
        ].sort(),
      );

      // 2. Render-linked install: SKILL.md from $GSTACK_STATE_ROOT/render/claude/review, sections from checkout
      const renderedReview = path.join(stateRoot, "render", "claude", "review");
      fs.mkdirSync(path.join(renderedReview, "sections"), { recursive: true });
      fs.writeFileSync(
        path.join(renderedReview, "SKILL.md"),
        "---\nname: review\ndescription: Review\n---\n!`bin/gstack-skill-load preamble review/sections/preamble.md`\nRead `sections/workflow.md`.\n",
      );
      fs.writeFileSync(path.join(renderedReview, "sections", "preamble.md"), "# Preamble\n");
      fs.writeFileSync(path.join(renderedReview, "sections", "workflow.md"), "Workflow body.\n" + "x".repeat(400) + "\n");

      const renderSkills = path.join(tmp, "render-skills");
      fs.mkdirSync(path.join(renderSkills, "review"), { recursive: true });
      fs.symlinkSync(path.join(renderedReview, "SKILL.md"), path.join(renderSkills, "review", "SKILL.md"));
      fs.symlinkSync(path.join(renderedReview, "sections"), path.join(renderSkills, "review", "sections"));

      const renderBill = buildBill(renderSkills, { stateRoot });
      const renderRow = renderBill.skills.find((s) => s.name === "review")!;
      expect(renderRow.fullRunExtraRefs.map((r) => r.path)).toEqual(["sections/workflow.md"]);

      const fakeFetch: typeof globalThis.fetch = (async (_url, init) => {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> };
        const content = payload.messages[0]?.content ?? "";
        return new Response(JSON.stringify({ input_tokens: content === "x" ? 11 : 10 + content.length }), { status: 200 });
      }) as typeof globalThis.fetch;
      const out = capture();
      const code = await contextBillMain([renderSkills, "--markdown", "--exact"], {
        stdout: out.stream,
        stderr: capture().stream,
        apiKey: "test-key",
        fetchImpl: fakeFetch,
        egressHome,
        stateRoot,
      });
      expect(code).toBe(0);
      expect(out.text()).toContain("**Token mode:** Exact");
      expect(out.text()).not.toMatch(/\(~[0-9,]+ tok\)/);
      expect(out.text()).toContain("; +1 section");
    });
  });

  it("enforces exact/bill parity on unforced shared preambles, canonical test exclusions, relative sibling links, and earlier-sorting aliases", () => {
    withTempDir("context-bill-full-run-blockers-", (tmp) => {
      const repo = path.join(tmp, "repo");
      // Shared root preamble outside any skill dir
      fs.mkdirSync(path.join(repo, "sections"), { recursive: true });
      fs.writeFileSync(path.join(repo, "sections", "preamble.md"), "# Shared Root Preamble\n");

      // Skill without a forced preamble directive
      writeSkill(
        repo,
        "alpha",
        [
          "Read `templates/guide.md` during execution.",
          "Also read `docs-link.md` and `z-target.md`.",
        ].join("\n") + "\n",
      );
      const alphaDir = path.join(repo, "alpha");
      fs.mkdirSync(path.join(alphaDir, "sections"), { recursive: true });
      fs.mkdirSync(path.join(alphaDir, "templates"), { recursive: true });
      fs.mkdirSync(path.join(alphaDir, "references"), { recursive: true });
      fs.mkdirSync(path.join(alphaDir, "tests"), { recursive: true });

      // Blocker 3: relative sibling link & parent-relative link from a subdirectory
      fs.writeFileSync(path.join(alphaDir, "templates", "guide.md"), "See [sibling.md](sibling.md) for limits.\n");
      fs.writeFileSync(path.join(alphaDir, "templates", "sibling.md"), "See [deep](../references/deep.md).\n");
      fs.writeFileSync(path.join(alphaDir, "references", "deep.md"), "Deep ref content.\n");

      // Blocker 4: real section + target file, plus earlier-sorting unreferenced aliases
      fs.writeFileSync(path.join(alphaDir, "sections", "workflow.md"), "Workflow section body.\n");
      fs.writeFileSync(path.join(alphaDir, "z-target.md"), "Target referenced by z-target.md.\n");

      // Blocker 2: private fixture inside tests/
      fs.writeFileSync(path.join(alphaDir, "tests", "private.md"), "PRIVATE FIXTURE SECRET\n");

      if (process.platform !== "win32") {
        // Blocker 1: unforced sections/preamble.md -> shared root preamble
        fs.symlinkSync(path.join(repo, "sections", "preamble.md"), path.join(alphaDir, "sections", "preamble.md"));
        // Blocker 2: ordinary alias name -> excluded tests/ target
        fs.symlinkSync(path.join(alphaDir, "tests", "private.md"), path.join(alphaDir, "docs-link.md"));
        // Blocker 4: earlier-sorting aliases outside sections/ and for z-target.md
        fs.symlinkSync(path.join(alphaDir, "sections", "workflow.md"), path.join(alphaDir, "a-section-alias.md"));
        fs.symlinkSync(path.join(alphaDir, "z-target.md"), path.join(alphaDir, "a-ref-alias.md"));
      }

      const bill = buildBill(repo);
      const alpha = bill.skills.find((s) => s.name === "alpha")!;
      expect(alpha.forcedPreamble).toBeNull();
      expect(alpha.fullRunExtraRefs.map((r) => [r.path, r.kind])).toEqual([
        ["references/deep.md", "ref"],
        ["sections/workflow.md", "section"],
        ["templates/guide.md", "ref"],
        ["templates/sibling.md", "ref"],
        ["z-target.md", "ref"],
      ]);

      const send = exactSendSetForMarkdown(repo, { skill: "alpha" });
      const sentReals = send.files.map((f) => f.real).sort();
      const expectedReals = [
        fs.realpathSync(path.join(alphaDir, "SKILL.md")),
        fs.realpathSync(path.join(alphaDir, "sections", "workflow.md")),
        fs.realpathSync(path.join(alphaDir, "templates", "guide.md")),
        fs.realpathSync(path.join(alphaDir, "templates", "sibling.md")),
        fs.realpathSync(path.join(alphaDir, "references", "deep.md")),
        fs.realpathSync(path.join(alphaDir, "z-target.md")),
      ].sort();
      expect(sentReals).toEqual(expectedReals);
      // Neither the unforced shared preamble nor the tests/private.md target is sent.
      expect(sentReals).not.toContain(fs.realpathSync(path.join(repo, "sections", "preamble.md")));
      expect(sentReals).not.toContain(fs.realpathSync(path.join(alphaDir, "tests", "private.md")));
    });
  });

  it("exactSendSet includes canonical references/preamble.md and refuses symlink escapes outside billedRoot", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-bill-canon-"));
      try {
        const installed = path.join(dir, "skills");
        const outside = path.join(dir, "outside-secret.md");
        fs.writeFileSync(outside, "# SECRET OUTSIDE FILE\n".repeat(40));
        fs.mkdirSync(path.join(installed, "gstack", "references"), { recursive: true });
        fs.mkdirSync(path.join(installed, "review"), { recursive: true });
        fs.writeFileSync(path.join(installed, "gstack", "references", "preamble.md"), "# gstack shared preamble (claude)\n".repeat(12));
        fs.writeFileSync(
          path.join(installed, "review", "SKILL.md"),
          [
            "---",
            "name: review",
            "description: Installed skill pointing to canonical preamble.",
            "---",
            "",
            "### Shared preamble (load first)",
            "Read `../gstack/references/preamble.md` relative to this SKILL.md before continuing.",
            "",
          ].join("\n"),
        );

        const bill = buildBill(installed);
        const review = bill.skills.find((s) => s.name === "review")!;
        expect(review.forcedPreamble).not.toBeNull();
        expect(review.forcedPreamble!.missing).toBe(false);
        expect(review.forcedPreamble!.bytes).toBeGreaterThan(100);

        const send = exactSendSet(installed);
        const sentReals = send.files.map((f) => f.real);
        expect(sentReals).toContain(fs.realpathSync(path.join(installed, "gstack", "references", "preamble.md")));
        expect(send.refused).toEqual([]);

        if (process.platform !== "win32") {
          fs.rmSync(path.join(installed, "gstack", "references", "preamble.md"));
          fs.symlinkSync(outside, path.join(installed, "gstack", "references", "preamble.md"));
          const escapedBill = buildBill(installed);
          const escapedReview = escapedBill.skills.find((s) => s.name === "review")!;
          expect(escapedReview.forcedPreamble?.missing ?? true).toBe(true);
          const escapedSend = exactSendSet(installed);
          expect(escapedSend.files.map((f) => f.real)).not.toContain(fs.realpathSync(outside));
          expect(escapedSend.refused.map((f) => f.real)).toContain(fs.realpathSync(outside));
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
  });
});
