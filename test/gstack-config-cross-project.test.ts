/**
 * #2673: gstack-config set must reject malformed cross_project_learnings.
 *
 * Empty get is the first-run prompt sentinel (pinned in
 * gstack-config-defaults.test.ts). Skills only enable on the literal "true".
 * A typo used to store verbatim and exit 0, so the feature stayed off and
 * the prompt never returned. Unlike pair_agent / redact_prepush_hook, do
 * not coerce to a default — that would still persist a value and still
 * kill the sentinel. Follow codex_reviews: reject, leave existing.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const CONFIG = path.resolve(import.meta.dir, "..", "bin", "gstack-config");
let stateRoot: string;

function cfg(args: string[]): { code: number; out: string; err: string } {
  const r = spawnSync(CONFIG, args, {
    timeout: 30_000,
    encoding: "utf8",
    env: { ...process.env, GSTACK_STATE_ROOT: stateRoot },
  });
  // null status = killed by signal, never success — map to -1, not 0.
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
}

beforeEach(() => {
  stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-config-xproj-"));
});

afterEach(() => {
  fs.rmSync(stateRoot, { recursive: true, force: true });
});

describe("cross_project_learnings set domain (#2673)", () => {
  test("empty get is still the first-run sentinel", () => {
    const r = cfg(["get", "cross_project_learnings"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
  });

  test("true and false round-trip", () => {
    expect(cfg(["set", "cross_project_learnings", "true"]).code).toBe(0);
    expect(cfg(["get", "cross_project_learnings"]).out).toBe("true");
    expect(cfg(["set", "cross_project_learnings", "false"]).code).toBe(0);
    expect(cfg(["get", "cross_project_learnings"]).out).toBe("false");
  });

  test("typo is rejected and does not write", () => {
    const r = cfg(["set", "cross_project_learnings", "ture"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("not recognized");
    expect(r.err).toContain("cross_project_learnings");
    const got = cfg(["get", "cross_project_learnings"]);
    expect(got.code).toBe(0);
    expect(got.out).toBe("");
  });

  test("typo leaves an existing valid value unchanged", () => {
    expect(cfg(["set", "cross_project_learnings", "true"]).code).toBe(0);
    const r = cfg(["set", "cross_project_learnings", "yes"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Existing value left unchanged");
    expect(cfg(["get", "cross_project_learnings"]).out).toBe("true");
  });
});

describe("rendered LEARNINGS_SEARCH CROSS_PROJECT normalization", () => {
  const ROOT = path.resolve(import.meta.dir, "..");
  const preflight = fs.readFileSync(path.join(ROOT, "office-hours", "sections", "preflight.md"), "utf8");
  const startIdx = preflight.indexOf("_CROSS_PROJ=$(");
  const endIdx = preflight.indexOf("\n```", startIdx);
  const renderedBlock = preflight.slice(startIdx, endIdx);

  function runRenderedLearnings(opts: { brokenConfig?: boolean } = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-learnings-xproj-"));
    try {
      const binDir = path.join(tmp, "bin");
      fs.mkdirSync(binDir, { recursive: true });
      const argsLog = path.join(tmp, "search-args.log");
      if (opts.brokenConfig) {
        fs.writeFileSync(path.join(binDir, "gstack-config"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
      } else {
        for (const f of ["gstack-config", "gstack-state-root.sh"]) {
          fs.copyFileSync(path.join(ROOT, "bin", f), path.join(binDir, f));
          fs.chmodSync(path.join(binDir, f), 0o755);
        }
      }
      fs.writeFileSync(
        path.join(binDir, "gstack-learnings-search"),
        `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > "${argsLog}"\necho "SEARCH_OK"\n`,
        { mode: 0o755 },
      );
      const script = renderedBlock.replaceAll("~/.claude/skills/gstack/bin", binDir);
      const r = spawnSync("bash", ["-euo", "pipefail", "-c", script], {
        timeout: 30_000,
        encoding: "utf8",
        env: { ...process.env, GSTACK_STATE_ROOT: stateRoot },
      });
      const searchArgs = fs.existsSync(argsLog) ? fs.readFileSync(argsLog, "utf8").trim() : "";
      return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "", searchArgs };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  test("fresh unset config normalizes to CROSS_PROJECT: unset without changing the empty default", () => {
    const r = runRenderedLearnings();
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("CROSS_PROJECT: unset\n");
    expect(r.searchArgs).toBe("--limit 10");
    // Underlying gstack-config default remains empty.
    expect(cfg(["get", "cross_project_learnings"])).toEqual({ code: 0, out: "", err: "" });
  });

  test("cross_project_learnings=true prints true and passes --cross-project", () => {
    expect(cfg(["set", "cross_project_learnings", "true"]).code).toBe(0);
    const r = runRenderedLearnings();
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("CROSS_PROJECT: true\n");
    expect(r.searchArgs).toBe("--limit 10 --cross-project");
  });

  test("cross_project_learnings=false prints false and stays project-scoped", () => {
    expect(cfg(["set", "cross_project_learnings", "false"]).code).toBe(0);
    const r = runRenderedLearnings();
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("CROSS_PROJECT: false\n");
    expect(r.searchArgs).toBe("--limit 10");
  });

  test("failing gstack-config falls back to CROSS_PROJECT: unset even under set -e", () => {
    const r = runRenderedLearnings({ brokenConfig: true });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("CROSS_PROJECT: unset\n");
    expect(r.searchArgs).toBe("--limit 10");
  });
});
