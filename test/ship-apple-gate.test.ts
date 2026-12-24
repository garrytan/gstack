/**
 * The Apple release section loads before /gstack-ship's branch gate, and
 * says the numbered steps don't apply to it. A solo developer with a clean
 * tree on main who ships to TestFlight must not be stopped by "Ship from a
 * feature branch", and an ordinary ship on the base branch must be.
 */

import { describe, test, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const PAGE = readFileSync(join(import.meta.dir, "..", "ship", "SKILL.md"), "utf-8");
const GATE = 'On the base branch itself, stop: "Ship from a feature branch."';

describe("ship Apple gate ordering (R2)", () => {
  test("the Apple section is read before the branch gate, and skips the steps", () => {
    const appleRead = PAGE.indexOf("sections/apple-release.md");
    expect(PAGE).toContain("An App Store or TestFlight release doesn't use the steps below:");
    expect(appleRead).toBeGreaterThan(-1);
    expect(appleRead).toBeLessThan(PAGE.indexOf(GATE));
  });

  test("the branch gate appears exactly once", () => {
    expect(PAGE.split(GATE)).toHaveLength(2);
  });
});
