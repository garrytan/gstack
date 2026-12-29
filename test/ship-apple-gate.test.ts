/**
 * A solo developer with a clean tree on main who ships to TestFlight gets the
 * Apple section instead of /gstack-ship's own steps, so it is loaded before
 * them and says so. On the base branch an ordinary ship starts a branch and
 * goes on; it never pushes to the base branch and never stops to ask.
 */

import { describe, test, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const PAGE = readFileSync(join(import.meta.dir, "..", "ship", "SKILL.md"), "utf-8");
const GATE = "On the base branch, start a new branch for this change first.";

describe("ship Apple gate ordering (R2)", () => {
  test("the Apple section is read before the branch step, and skips the rest of the page", () => {
    const appleRead = PAGE.indexOf("sections/apple-release.md");
    expect(PAGE).toContain("An App Store or TestFlight release doesn't use the rest of this page:");
    expect(appleRead).toBeGreaterThan(-1);
    expect(appleRead).toBeLessThan(PAGE.indexOf(GATE));
  });

  test("the branch step appears exactly once", () => {
    expect(PAGE.split(GATE)).toHaveLength(2);
  });
});
