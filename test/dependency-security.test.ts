import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";

describe("security dependency overrides", () => {
  for (const [name, minimum] of [["sharp", "0.35.4"], ["qs", "6.16.1"], ["@hono/node-server", "2.1.3"], ["hono", "4.13.16"], ["semver", "7.8.6"]]) {
    test(`${name} resolves only versions at or above ${minimum}`, async () => {
      const lock = await Bun.file(join(import.meta.dir, "../bun.lock")).text();
      const versions = [...lock.matchAll(new RegExp(`"${name}@([^"]+)"`, "g"))];
      expect(versions.length).toBeGreaterThan(0);
      for (const match of versions) {
        expect(Bun.semver.satisfies(match[1], `>=${minimum}`)).toBe(true);
      }
    });
  }

  test("sharp is a declared dependency, and the pinned override satisfies it", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf8"));
    const declared = pkg.dependencies?.sharp;
    expect(typeof declared).toBe("string");
    const pinned = pkg.overrides?.sharp;
    expect(Bun.semver.satisfies(pinned, declared)).toBe(true);
  });

  test("sharp loads the patched runtime", () => {
    expect(Bun.semver.satisfies(sharp.versions.sharp, ">=0.35.4")).toBe(true);
  });
});
