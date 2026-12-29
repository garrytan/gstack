/**
 * Regression tests for #1539 — /review false positive rate on mature
 * frameworks (Django, 4/8 FPs).
 *
 * The test pins that /review ties every finding to a verbatim quote from the
 * file on disk and drops the ones it cannot.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

describe("#1539 a finding needs a quoted line", () => {
  test("review/SKILL.md ties every finding to a quoted line, and drops the ones it cannot", () => {
    const body = fs.readFileSync(path.join(ROOT, "review/SKILL.md"), "utf-8");
    expect(body).toContain("exact on-disk `path:line`, a verbatim quote from the file on disk, a reachable trigger");
    expect(body).toContain('Drop unanchored guesses, speculative "what if" claims');
  });
});
