/**
 * design/src/flag-utils.ts — integer-flag contract (#2032, eng-review 7A/8A).
 *
 * Lives under test/ (NOT design/test/) deliberately: design/test/ is invisible
 * to the bun test glob, scripts/test-free-shards TEST_ROOTS, and every CI
 * workflow (eng-review 11A), so a tripwire there guards nothing. flag-utils is
 * a pure module, so importing it from here is clean.
 *
 * The bug class: the design CLI parser yields string | true | undefined;
 * parseInt produced NaN that flowed silently into loop bounds and setTimeout —
 * `variants --count abc` generated ZERO variants and exited 0, `generate
 * --retry abc` was a silent no-op, `serve --timeout abc` died at boot.
 */

import { describe, test, expect } from "bun:test";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { parseIntFlag } from "../design/src/flag-utils";

const ROOT = path.resolve(import.meta.dir, "..");

const COUNT_SPEC = { name: "count", def: 3, min: 1, max: 7 } as const;
const RETRY_SPEC = { name: "retry", def: 0, min: 0 } as const;
const TIMEOUT_SPEC = { name: "timeout", def: 600, min: 1 } as const;

describe("parseIntFlag contract (#2032, codex 17a-c)", () => {
  test("undefined → default (flag absent)", () => {
    expect(parseIntFlag(undefined, COUNT_SPEC)).toEqual({ ok: true, value: 3 });
    expect(parseIntFlag(undefined, RETRY_SPEC)).toEqual({ ok: true, value: 0 });
  });

  test("non-numeric string → error, never a silent default ('--count abc')", () => {
    const r = parseIntFlag("abc", COUNT_SPEC);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('"abc" is not an integer');
  });

  test("bare flag (parser yields true) → error 'requires a value'", () => {
    const r = parseIntFlag(true, COUNT_SPEC);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("requires a value");
  });

  test("empty string → error 'requires a value'", () => {
    const r = parseIntFlag("", COUNT_SPEC);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("requires a value");
  });

  test("non-integer '3.7' → error (rejected, not silently truncated to 3)", () => {
    const r = parseIntFlag("3.7", COUNT_SPEC);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("not an integer");
  });

  test("below min → error ('--count 0' billed the user for 1 they asked 0 of; now loud)", () => {
    expect(parseIntFlag("0", COUNT_SPEC).ok).toBe(false);
    expect(parseIntFlag("-2", COUNT_SPEC).ok).toBe(false);
    // retry allows 0 (min: 0)
    expect(parseIntFlag("0", RETRY_SPEC)).toEqual({ ok: true, value: 0 });
  });

  test("above max → clamp WITH warning (capability limit, not a user mistake)", () => {
    const r = parseIntFlag("99", COUNT_SPEC);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toBe(7);
      expect(r.warning).toContain("exceeds the maximum");
    }
  });

  test("in-range integers pass through untouched", () => {
    expect(parseIntFlag("3", COUNT_SPEC)).toEqual({ ok: true, value: 3 });
    expect(parseIntFlag(5, COUNT_SPEC)).toEqual({ ok: true, value: 5 });
    expect(parseIntFlag("120", TIMEOUT_SPEC)).toEqual({ ok: true, value: 120 });
  });

  test("retry-NaN and timeout-NaN are errors, not silent no-ops (#2032 siblings)", () => {
    // Pre-fix: --retry abc → generate() loop never ran (attempt <= NaN),
    // printed null, exited 0. --timeout abc → setTimeout(NaN) ≈ immediate
    // SERVE_TIMEOUT. Both members of the same NaN class, same file.
    expect(parseIntFlag("abc", RETRY_SPEC).ok).toBe(false);
    expect(parseIntFlag("abc", TIMEOUT_SPEC).ok).toBe(false);
  });

  test("NaN number input (legacy pre-parsed callers) → error", () => {
    expect(parseIntFlag(Number.NaN, COUNT_SPEC).ok).toBe(false);
  });
});

describe("normalizeIntFlag CLI wrapper (exit-1 semantics)", () => {
  function runWrapper(rawExpr: string, specExpr: string): { status: number; stderr: string } {
    // Forward slashes: a raw Windows ROOT embeds backslashes into the eval
    // string where they act as ESCAPES ("D:\\a\\gstack" imports as
    // "D:agstack" — first Windows lane run). Import specifiers accept
    // forward slashes on every platform.
    const script = `
      import { normalizeIntFlag } from "${ROOT.replaceAll('\\', '/')}/design/src/flag-utils";
      const v = normalizeIntFlag(${rawExpr}, ${specExpr});
      console.log("VALUE:" + v);
    `;
    const res = spawnSync("bun", ["-e", script], { encoding: "utf-8", cwd: ROOT, timeout: 30_000 });
    return { status: res.status ?? -1, stderr: res.stderr ?? "" };
  }

  test("invalid input exits 1 with the error on stderr", () => {
    const r = runWrapper('"abc"', '{ name: "count", def: 3, min: 1, max: 7 }');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not an integer");
  });

  test("clamp warns on stderr but exits 0", () => {
    const r = runWrapper('"99"', '{ name: "count", def: 3, min: 1, max: 7 }');
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("exceeds the maximum");
  });
});

describe("$D serve --no-daemon --timeout validation", () => {
  const CLI_PATH = path.join(ROOT, "design", "src", "cli.ts");

  function runServeNoDaemon(timeoutArgs: string[]): { status: number; stdout: string; stderr: string } {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-serve-timeout-"));
    try {
      const htmlPath = path.join(tmp, "board.html");
      fs.writeFileSync(htmlPath, "<html><body>board</body></html>");
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) env[k] = v;
      }
      if (process.platform !== "win32") {
        const binDir = path.join(tmp, "bin");
        fs.mkdirSync(binDir);
        for (const opener of ["xdg-open", "open"]) {
          fs.writeFileSync(path.join(binDir, opener), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        }
        env.PATH = `${binDir}${path.delimiter}${env.PATH ?? ""}`;
      }
      const res = spawnSync(
        process.execPath,
        [CLI_PATH, "serve", "--html", htmlPath, "--no-daemon", ...timeoutArgs],
        { encoding: "utf-8", cwd: ROOT, env, timeout: 15_000 },
      );
      return { status: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  for (const [label, args, pattern] of [
    ["non-numeric string (abc)", ["--timeout", "abc"], /Invalid --timeout: "abc" is not an integer/],
    ["suffixed duration (10m)", ["--timeout", "10m"], /Invalid --timeout: "10m" is not an integer/],
    ["zero (0)", ["--timeout", "0"], /Invalid --timeout: 0 is below the minimum of 1/],
    ["negative (-5)", ["--timeout", "-5"], /Invalid --timeout: -5 is below the minimum of 1/],
    ["bare flag (--timeout)", ["--timeout"], /--timeout requires a value/],
  ] as const) {
    test(`rejects ${label} before starting the server`, () => {
      const r = runServeNoDaemon([...args]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(pattern);
      expect(r.stderr).not.toContain("SERVE_STARTED");
    });
  }

  test("valid integer --timeout still reaches serve() and times out after 1s", () => {
    const r = runServeNoDaemon(["--timeout", "1"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("SERVE_STARTED:");
    expect(r.stderr).toContain("SERVE_TIMEOUT: after=1s");
  });
});
