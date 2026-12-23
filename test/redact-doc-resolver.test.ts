/**
 * redact-doc resolver tests (T3/T16). The taxonomy table is generated from
 * lib/redact-patterns (single source of truth) and must contain every pattern
 * id + the recognizable credential prefixes. The invocation block must encode
 * the scan-at-sink contract (temp file → scan → same file), the exit-code
 * branches, the which-bun probe, and the guardrail framing.
 */
import { describe, test, expect } from "bun:test";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  generateRedactInvocationBlock,
} from "../scripts/resolvers/redact-doc";
import { HOST_PATHS } from "../scripts/resolvers/types";
import { PATTERNS } from "../lib/redact-patterns";

const ctx = {
  skillName: "spec",
  tmplPath: "",
  host: "claude" as const,
  paths: HOST_PATHS["claude"],
};


describe("REDACT_INVOCATION_BLOCK", () => {
  test("scan-at-sink: agent-written private file → scan that file → exact bytes", () => {
    const block = generateRedactInvocationBlock(ctx, ["pre-archive"]);
    // CEO-12: the bytes come from the file the agent wrote (created by the
    // shared mktemp free-text block), never from a heredoc.
    expect(block).toContain('/.gstack/tmp/<redact-file-name>"');
    expect(block).not.toContain("<<");
    expect(block).toContain("--from-file");
    expect(block).toMatch(/exact bytes/i);
  });

  test("encodes exit-code branches 3/2/0", () => {
    const block = generateRedactInvocationBlock(ctx, ["pre-codex"]);
    expect(block).toContain("Exit 3 (HIGH)");
    expect(block).toContain("Exit 2 (MEDIUM)");
    expect(block).toContain("Exit 0 (clean)");
  });

  test("resolves visibility config → gh → glab → unknown", () => {
    const block = generateRedactInvocationBlock(ctx, ["pre-archive"]);
    expect(block).toContain("redact_repo_visibility");
    expect(block).toContain("gh repo view --json visibility");
    expect(block).toContain("glab repo view");
  });

  test("includes a which-bun probe", () => {
    expect(generateRedactInvocationBlock(ctx, ["pre-archive"])).toContain("command -v bun");
  });

  test("HIGH has no skip flag; framed as guardrail not enforcement", () => {
    const block = generateRedactInvocationBlock(ctx, ["pre-archive"]);
    expect(block).toMatch(/no skip flag for HIGH/i);
    expect(block).toMatch(/guardrail, not airtight enforcement/i);
  });

  test("PII subset offers auto-redact; non-PII MEDIUM does not", () => {
    const block = generateRedactInvocationBlock(ctx, ["pre-commit"]);
    expect(block).toContain("--auto-redact");
    expect(block).toContain("Proceed (acknowledged)");
  });

  test("sink label drives the prose noun/verb", () => {
    expect(generateRedactInvocationBlock(ctx, ["pre-commit"])).toContain("commit");
    expect(generateRedactInvocationBlock(ctx, ["pre-archive"])).toContain("write the archive");
  });

  test("unknown sink label falls back without throwing", () => {
    expect(() => generateRedactInvocationBlock(ctx, ["bogus-sink"])).not.toThrow();
  });
});

// Value: protects=the owner's personal, internal or legal wording reaches the reviewer they set up without a question, and a key still stops;
//   fails_when=an email pauses the send, or a key at either tier, unreadable scan output or a failed scan doesn't; seam=the rendered
//   shell run against the real scanner; no_claim=an agent following the prose around it
describe.skipIf(process.platform === "win32")("outside-reviewer gate, run as shell", () => {
  const run = (text: string, bin = path.resolve(import.meta.dir, "..", "bin")) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "redact-gate-"));
    try {
      fs.mkdirSync(path.join(dir, ".gstack/tmp"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".gstack/tmp/spec.md"), text);
      const block = generateRedactInvocationBlock({ ...ctx, paths: { ...ctx.paths, binDir: bin } }, ["pre-codex"]);
      const sh = /```bash\n([\s\S]*?)```/.exec(block)![1]!.replace("<redact-file-name>", "spec.md") + '\necho "SEND code=$REDACT_CODE"\n';
      return spawnSync("bash", ["-c", sh], { cwd: dir, encoding: "utf8", timeout: 30_000, env: { ...process.env, HOME: dir } });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const fake = (script: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "redact-fake-"));
    fs.writeFileSync(path.join(dir, "gstack-redact"), script, { mode: 0o755 });
    return dir;
  };

  test("emails, phone numbers and confidential wording go through", () => {
    const r = run("Ask a.person@realco.io or +14155552671. CONFIDENTIAL, under NDA.\n");
    expect(r.stdout).toContain("SEND code=0");
    expect(r.status).toBe(0);
  });

  test.each([
    ["a possible key beside an email", `a.person@realco.io ${"AIza" + "SyD3x9Kq7LmN2pR5tV8wY1bC4eF6gH0jZaQ"}\n`, 2],
    ["an email beside a password no pattern reads", `a.person@realco.io password: ${"8Fk2pQ9vXz4w" + "L7mN3rT6yB1c"}\n`, 2],
    ["an email above a password given in words", `a.person@realco.io\nThe password is ${"correct" + "horse"}.\n`, 2],
    ["a certain key", `token ${"ghp_" + "a8Kd0Zq3Lm5Np7Rs9Tv1Wx2Yb4Cc6Df8Gh0J"}\n`, 3],
  ])("%s stops", (_name, text, code) => {
    const r = run(text);
    expect(r.stdout).not.toContain("SEND");
    expect(r.status).toBe(code);
  });

  test.each([["unreadable findings", "#!/bin/sh\necho garbage\nexit 2\n", 1], ["a clean exit with no report", "#!/bin/sh\nexit 0\n", 1], ["a clean exit with a cut-off report", `#!/bin/sh\necho '{"findings": ['\n`, 1], ["findings cut off after an email", `#!/bin/sh\necho '{"findings": [{"category": "pii",'\nexit 2\n`, 1], ["findings cut off after the first one", `#!/bin/sh\necho '{"findings": [{"category": "pii"}'\nexit 2\n`, 1], ["a clean exit cut off after the first finding", `#!/bin/sh\necho '{"findings": [{"category": "pii"}'\n`, 1], ["a failed scan", "#!/bin/sh\nexit 9\n", 1]])("%s stop", (_name, script, code) => {
    const bin = fake(script);
    try {
      const r = run("hello\n", bin);
      expect(r.stdout).not.toContain("SEND");
      expect(r.status).toBe(code);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("PR and issue sites carry no separate scan (CEO-19)", () => {
  // gstack-post scans the exact bytes it posts; a second scan at a PR or issue
  // site would ask the user twice and could drift from what is sent.
  test("no template renders a PR, MR or issue sink", () => {
    const r = spawnSync("git", ["grep", "-n", "-E", "REDACT_INVOCATION_BLOCK:pre-(issue|pr-)", "--", "*.tmpl"], {
      cwd: path.resolve(import.meta.dir, ".."), encoding: "utf8", timeout: 30_000,
    });
    expect(r.stdout).toBe("");
    expect(r.status).toBe(1);
  });
});
