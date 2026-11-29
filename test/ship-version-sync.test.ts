// /ship Step 12: VERSION ↔ package.json drift detection + repair.
// Mirrors the bash blocks in ship/SKILL.md.tmpl Step 12. When the template
// changes, update both sides together.
//
// Coverage gap: node-absent + bun-present path. Simulating "no node" in-process
// is flaky across dev machines; covered by manual spot-check + CI running on
// bun-only images if/when we add them.

import { test, expect, beforeEach, afterEach } from "bun:test";
import { execSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { between, expectAbsent, expectMentions } from './helpers/prompt-structure';
import { runBashScript } from './helpers/bash-script';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ship-drift-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const writeFiles = (files: Record<string, string>) => {
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
};

const pkgJson = (version: string | null, extra: Record<string, unknown> = {}) =>
  JSON.stringify(
    version === null ? { name: "x", ...extra } : { name: "x", version, ...extra },
    null,
    2,
  ) + "\n";

const idempotency = (base: string): { stdout: string; code: number } => {
  const script = `
cd "${dir}" || exit 2
BASE_VERSION="${base}"
CURRENT_VERSION=$(cat VERSION 2>/dev/null | tr -d '\\r\\n[:space:]' || echo "0.0.0.0")
[ -z "$CURRENT_VERSION" ] && CURRENT_VERSION="0.0.0.0"
PKG_VERSION=""
PKG_EXISTS=0
if [ -f package.json ]; then
  PKG_EXISTS=1
  if command -v node >/dev/null 2>&1; then
    PKG_VERSION=$(node -e 'const p=require("./package.json");process.stdout.write(p.version||"")' 2>/dev/null)
    PARSE_EXIT=$?
  elif command -v bun >/dev/null 2>&1; then
    PKG_VERSION=$(bun -e 'const p=require("./package.json");process.stdout.write(p.version||"")' 2>/dev/null)
    PARSE_EXIT=$?
  else
    echo "ERROR: no parser"; exit 1
  fi
  if [ "$PARSE_EXIT" != "0" ]; then
    echo "ERROR: invalid JSON"; exit 1
  fi
fi
if [ "$CURRENT_VERSION" = "$BASE_VERSION" ]; then
  if [ "$PKG_EXISTS" = "1" ] && [ -n "$PKG_VERSION" ] && [ "$PKG_VERSION" != "$CURRENT_VERSION" ]; then
    echo "STATE: DRIFT_UNEXPECTED"; exit 1
  fi
  echo "STATE: FRESH"
else
  if [ "$PKG_EXISTS" = "1" ] && [ -n "$PKG_VERSION" ] && [ "$PKG_VERSION" != "$CURRENT_VERSION" ]; then
    echo "STATE: DRIFT_STALE_PKG"
  else
    echo "STATE: ALREADY_BUMPED"
  fi
fi`;
  try {
    const stdout = execSync(script, { shell: "/bin/bash", encoding: "utf8", timeout: 30_000 });
    return { stdout: stdout.trim(), code: 0 };
  } catch (e: any) {
    return { stdout: (e.stdout || "").toString().trim(), code: e.status ?? 1 };
  }
};

const bump = (newVer: string): { code: number } => {
  const script = `
cd "${dir}" || exit 2
NEW_VERSION="${newVer}"
if ! printf '%s' "$NEW_VERSION" | grep -qE '^[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+$'; then
  echo "invalid semver" >&2; exit 1
fi
echo "$NEW_VERSION" > VERSION
if [ -f package.json ]; then
  node -e 'const fs=require("fs"),p=require("./package.json");p.version=process.argv[1];fs.writeFileSync("package.json",JSON.stringify(p,null,2)+"\\n")' "$NEW_VERSION"
fi`;
  try {
    execSync(script, { shell: "/bin/bash", stdio: "pipe", timeout: 30_000 });
    return { code: 0 };
  } catch (e: any) {
    return { code: e.status ?? 1 };
  }
};

const syncRepair = (): { code: number } => {
  const script = `
cd "${dir}" || exit 2
REPAIR_VERSION=$(cat VERSION | tr -d '\\r\\n[:space:]')
if ! printf '%s' "$REPAIR_VERSION" | grep -qE '^[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+$'; then
  echo "invalid repair semver" >&2; exit 1
fi
node -e 'const fs=require("fs"),p=require("./package.json");p.version=process.argv[1];fs.writeFileSync("package.json",JSON.stringify(p,null,2)+"\\n")' "$REPAIR_VERSION"`;
  try {
    execSync(script, { shell: "/bin/bash", stdio: "pipe", timeout: 30_000 });
    return { code: 0 };
  } catch (e: any) {
    return { code: e.status ?? 1 };
  }
};

const pkgVersion = () =>
  JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;

test("rendered drift repair rejoins the existing-version queue check", () => {
  const ship = readFileSync(join(import.meta.dir, '../ship/SKILL.md'), 'utf8');
  const version = ship.slice(ship.indexOf('## Step 12:'), ship.indexOf('## Step 14:')).replace(/\s+/g, ' ');
  expect(version).toMatch(/DRIFT_STALE_PKG[^\n]+repair[^\n]+reclassify[^\n]+ALREADY_BUMPED[^\n]+queue/);
  expect(version).toContain('--current-version "$BASE_VERSION"');
  expect(version).toContain('CANDIDATE_VERSION');
  expect(version).toMatch(/keep[^\n]+NEW_VERSION[^\n]+currentVersion/);
});

test("rendered queue dispatch preserves offline git candidates without empty fallback fallthrough", () => {
  const ship = readFileSync(join(import.meta.dir, '../ship/SKILL.md'), 'utf8');
  const qualifyAt = ship.indexOf('**Qualify first:**');
  const usableAt = ship.indexOf('**Usable candidate:**');
  const missingAt = ship.indexOf('**No usable candidate:**');
  expect(qualifyAt).toBeGreaterThanOrEqual(0);
  expect(usableAt).toBeGreaterThan(qualifyAt);
  expect(usableAt).toBeGreaterThanOrEqual(0);
  expect(missingAt).toBeGreaterThan(usableAt);
  const qualify = ship.slice(qualifyAt, usableAt).replace(/\s+/g, ' ');
  const usable = ship.slice(usableAt, missingAt).replace(/\s+/g, ' ');
  const missing = ship.slice(missingAt, ship.indexOf('4. **Write the bump**', missingAt)).replace(/\s+/g, ' ');
  expect(qualify).toContain('`offline:false` qualifies; `offline:true` qualifies only with `fallback:"git"`');
  expectMentions(qualify, [['without', 'malformed', 'fallback']], 'qualify');
  expect(usable).toContain('warnings and claimed queue');
  expect(usable).toContain('CANDIDATE_VERSION');
  expect(missing).toContain('local `BUMP_LEVEL` arithmetic');
  expect(missing).toContain('ALREADY_BUMPED keeps `currentVersion`');
  expect(missing).not.toContain('CANDIDATE_VERSION');
});

// --- Idempotency classification: 6 cases ---

test("FRESH: VERSION == base, pkg synced", () => {
  writeFiles({ VERSION: "0.0.0.0\n", "package.json": pkgJson("0.0.0.0") });
  expect(idempotency("0.0.0.0")).toEqual({ stdout: "STATE: FRESH", code: 0 });
});

test("FRESH: VERSION == base, no package.json", () => {
  writeFiles({ VERSION: "0.0.0.0\n" });
  expect(idempotency("0.0.0.0")).toEqual({ stdout: "STATE: FRESH", code: 0 });
});

test("ALREADY_BUMPED: VERSION ahead, pkg synced", () => {
  writeFiles({ VERSION: "0.1.0.0\n", "package.json": pkgJson("0.1.0.0") });
  expect(idempotency("0.0.0.0")).toEqual({ stdout: "STATE: ALREADY_BUMPED", code: 0 });
});

test("ALREADY_BUMPED: VERSION ahead, no package.json", () => {
  writeFiles({ VERSION: "0.1.0.0\n" });
  expect(idempotency("0.0.0.0")).toEqual({ stdout: "STATE: ALREADY_BUMPED", code: 0 });
});

test("DRIFT_STALE_PKG: VERSION ahead, pkg stale", () => {
  writeFiles({ VERSION: "0.1.0.0\n", "package.json": pkgJson("0.0.0.0") });
  expect(idempotency("0.0.0.0")).toEqual({ stdout: "STATE: DRIFT_STALE_PKG", code: 0 });
});

test("DRIFT_UNEXPECTED: VERSION == base, pkg edited (exits non-zero)", () => {
  writeFiles({ VERSION: "0.0.0.0\n", "package.json": pkgJson("0.5.0.0") });
  const r = idempotency("0.0.0.0");
  expect(r.stdout.startsWith("STATE: DRIFT_UNEXPECTED")).toBe(true);
  expect(r.code).toBe(1);
});

// --- Parse failures: 2 cases ---

test("idempotency: invalid JSON exits non-zero with clear error", () => {
  writeFiles({ VERSION: "0.1.0.0\n", "package.json": "{ not valid" });
  const r = idempotency("0.0.0.0");
  expect(r.code).toBe(1);
  expect(r.stdout).toContain("invalid JSON");
});

test("idempotency: package.json with no version field treated as <none>", () => {
  writeFiles({ VERSION: "0.1.0.0\n", "package.json": pkgJson(null) });
  // PKG_VERSION is empty → drift check skipped → ALREADY_BUMPED
  expect(idempotency("0.0.0.0")).toEqual({ stdout: "STATE: ALREADY_BUMPED", code: 0 });
});

// --- Bump: 3 cases ---

test("bump: writes VERSION and package.json in sync", () => {
  writeFiles({ VERSION: "0.0.0.0\n", "package.json": pkgJson("0.0.0.0") });
  expect(bump("0.1.0.0").code).toBe(0);
  expect(readFileSync(join(dir, "VERSION"), "utf8").trim()).toBe("0.1.0.0");
  expect(pkgVersion()).toBe("0.1.0.0");
});

test("bump: rejects invalid NEW_VERSION", () => {
  writeFiles({ VERSION: "0.0.0.0\n", "package.json": pkgJson("0.0.0.0") });
  const r = bump("not-a-version");
  expect(r.code).toBe(1);
  // VERSION is unchanged — validation runs before any write.
  expect(readFileSync(join(dir, "VERSION"), "utf8").trim()).toBe("0.0.0.0");
});

test("bump: no package.json is silent", () => {
  writeFiles({ VERSION: "0.0.0.0\n" });
  expect(bump("0.1.0.0").code).toBe(0);
  expect(readFileSync(join(dir, "VERSION"), "utf8").trim()).toBe("0.1.0.0");
  expect(existsSync(join(dir, "package.json"))).toBe(false);
});

// --- Adversarial review regressions: trailing whitespace + invalid REPAIR_VERSION ---

test("trailing CR in VERSION does not cause false DRIFT_STALE_PKG", () => {
  // Before the tr-strip fix, VERSION="0.1.0.0\r" read via cat would mismatch
  // pkg.version="0.1.0.0" and classify as DRIFT_STALE_PKG, then repair would
  // write garbage \r into package.json. Now CURRENT_VERSION is stripped.
  writeFileSync(join(dir, "VERSION"), "0.1.0.0\r\n");
  writeFileSync(join(dir, "package.json"), pkgJson("0.1.0.0"));
  expect(idempotency("0.0.0.0")).toEqual({ stdout: "STATE: ALREADY_BUMPED", code: 0 });
});

test("DRIFT REPAIR rejects invalid VERSION semver instead of propagating", () => {
  // If VERSION is corrupted/manually-edited to something non-semver, the
  // repair path must refuse rather than writing junk into package.json.
  writeFileSync(join(dir, "VERSION"), "not-a-semver\n");
  writeFileSync(join(dir, "package.json"), pkgJson("0.0.0.0"));
  const r = syncRepair();
  expect(r.code).toBe(1);
  // package.json must NOT have been overwritten with the garbage.
  expect(pkgVersion()).toBe("0.0.0.0");
});

// --- THE critical regression test: drift-repair does NOT double-bump ---

test("DRIFT REPAIR: sync path syncs pkg to VERSION without re-bumping", () => {
  // Simulate a prior /ship that bumped VERSION but failed to touch package.json.
  writeFiles({ VERSION: "0.1.0.0\n", "package.json": pkgJson("0.0.0.0") });
  // Idempotency classifies as DRIFT_STALE_PKG.
  expect(idempotency("0.0.0.0").stdout).toBe("STATE: DRIFT_STALE_PKG");
  // Sync-only repair runs — no re-bump.
  expect(syncRepair().code).toBe(0);
  // VERSION is unchanged. package.json now matches VERSION. No 0.2.0.0.
  expect(readFileSync(join(dir, "VERSION"), "utf8").trim()).toBe("0.1.0.0");
  expect(pkgVersion()).toBe("0.1.0.0");
});

// G1 (#2334, #2343): the generated /ship flow, driven against the real
// classifier on a versionless app, a monorepo, a release-please repo and a
// broken pin. Every state the CLI emits must have a dispatch arm, and the
// NO_VERSION arm must carry through to the CHANGELOG and title steps.
test("rendered /ship handles every version-source outcome the classifier emits", () => {
  const ship = readFileSync(join(import.meta.dir, "../ship/SKILL.md"), "utf8");
  const changelog = readFileSync(join(import.meta.dir, "../ship/sections/changelog.md"), "utf8");
  const step12 = ship.slice(ship.indexOf("## Step 12:"), ship.indexOf("## Step 14:")).replace(/\s+/g, " ");
  const prBody = readFileSync(join(import.meta.dir, "../ship/sections/pr-body.md"), "utf8");
  const step18 = prBody.slice(prBody.indexOf("### Prepare the title (Step 18)"), prBody.indexOf("## Step 19:")).replace(/\s+/g, " ");
  expect(step18.length).toBeGreaterThan(0);
  const classifyCmd = step12.match(/bun --no-env-file --config=\/dev\/null run \S+gstack-version-bump classify --base <base>/);
  expect(classifyCmd).not.toBeNull();
  const bin = join(import.meta.dir, "../bin/gstack-version-bump");
  const fixtures: Record<string, Record<string, string>> = {
    versionless: { "package.json": pkgJson("2.3.4") },
    monorepo: { "pnpm-workspace.yaml": "packages: []\n" },
    releasePlease: { "release-please-config.json": "{}" },
    brokenPin: { ".gstack-pin": "" },
  };
  for (const [name, files] of Object.entries(fixtures)) {
    const repo = mkdtempSync(join(tmpdir(), `ship-g1-${name}-`));
    try {
      for (const [rel, body] of Object.entries(files)) writeFileSync(join(repo, rel), body);
      if (name === "brokenPin") {
        execSync("mkdir -p .gstack && echo missing/VERSION > .gstack/version-path", { cwd: repo, shell: "/bin/bash", timeout: 10_000 });
      }
      execSync("git init -q -b main && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -qm base && git update-ref refs/remotes/origin/main HEAD", { cwd: repo, shell: "/bin/bash", timeout: 30_000 });
      let state = "";
      let code = 0;
      try {
        state = JSON.parse(execSync(`bun "${bin}" classify --base main`, { cwd: repo, stdio: "pipe", timeout: 30_000 }).toString()).state;
      } catch (e: any) {
        code = e.status;
      }
      if (name === "brokenPin") {
        expect(code).toBe(2);
        expect(step12).toMatch(/\*\*Exit 2\*\* → STOP[^.]*stderr/);
        expect(step12).toContain("Never substitute `0.0.0.0`");
      } else {
        expect(state).toBe("NO_VERSION");
        expect(step12).toContain(`**${state}** →`);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }
  const arm = step12.slice(step12.indexOf("**NO_VERSION** →"), step12.indexOf("**Exit 2** →"));
  expect(arm).toContain("`notice`");
  expect(arm).toContain("never create VERSION");
  expect(changelog).toMatch(/NO_VERSION[^\n]*skip this step/);
  expect(step18).toMatch(/NO_VERSION[^.]*replaces items 1-3/);
  expect(step18).toContain("no version prefix");
});

// GSTA-70: next-version marks a pick provisional with `complete:false` when
// open PRs' VERSION claims could not be read. Step 12 used to print the
// warning and write the pick as if it were a verified slot.
test("rendered Step 12 reruns, then asks, on an incomplete queue instead of treating it as verified", () => {
  const ship = readFileSync(join(import.meta.dir, "../ship/SKILL.md"), "utf8");
  const nextVersion = readFileSync(join(import.meta.dir, "../bin/gstack-next-version"), "utf8");
  expect(nextVersion).toMatch(/unknown_claims: unknownClaims,\s+complete,/);
  const qualifyAt = ship.indexOf("**Qualify first:**");
  const incompleteAt = ship.indexOf("**Incomplete** (`complete:false`)");
  const usableAt = ship.indexOf("**Usable candidate:**");
  expect(incompleteAt).toBeGreaterThan(qualifyAt);
  expect(usableAt).toBeGreaterThan(incompleteAt);
  const incomplete = ship.slice(incompleteAt, usableAt).replace(/\s+/g, " ");
  expect(incomplete).toContain("`unknown_claims`");
  expect(incomplete).toContain("may collide");
  expect(incomplete).toContain("Rerun item 3 once");
  expect(incomplete).toMatch(/still incomplete, AskUserQuestion: use it \(recommended[^)]*\) or stop/);
});

// GSTA-70: the rendered Step 12 write command, run verbatim against the real
// CLI, re-heads the branch's [Unreleased] entry under NEW_VERSION.
test("rendered Step 12 write re-heads an existing [Unreleased] entry and leaves released entries alone", () => {
  const ship = readFileSync(join(import.meta.dir, "../ship/SKILL.md"), "utf8");
  const step12 = ship.slice(ship.indexOf("## Step 12:"), ship.indexOf("## Step 14:"));
  const cmd = step12.match(/bun --no-env-file --config=\/dev\/null run \S+\/bin\/gstack-version-bump write [^\n]+/)?.[0];
  expect(cmd).toContain("--changelog CHANGELOG.md");
  const bin = join(import.meta.dir, "../bin");
  const runnable = cmd!.replace(/\S+\/bin\/gstack-version-bump/, join(bin, "gstack-version-bump"));
  const released = "## [1.0.0.0] - 2026-10-01\n\n- first\n";
  writeFiles({ VERSION: "1.0.0.0\n", "CHANGELOG.md": `# Changelog\n\n## [Unreleased]\n\n- branch change\n\n${released}` });
  execSync(runnable, { cwd: dir, shell: "/bin/bash", env: { ...process.env, NEW_VERSION: "1.0.1.0" }, stdio: "pipe", timeout: 30_000 });
  const changelog = readFileSync(join(dir, "CHANGELOG.md"), "utf8");
  expect(changelog).toMatch(/^# Changelog\n\n## \[1\.0\.1\.0\] - \d{4}-\d{2}-\d{2}\n\n- branch change\n\n/);
  expect(changelog.endsWith(released)).toBe(true);
  expect(changelog).not.toContain("[Unreleased]");
  writeFiles({ VERSION: "1.0.1.0\n", "CHANGELOG.md": `# Changelog\n\n${released}` });
  execSync(runnable, { cwd: dir, shell: "/bin/bash", env: { ...process.env, NEW_VERSION: "1.0.2.0" }, stdio: "pipe", timeout: 30_000 });
  expect(readFileSync(join(dir, "CHANGELOG.md"), "utf8")).toBe(`# Changelog\n\n${released}`);
});


// --- Queue readers without jq: /review Step 3.4 and /ship's queue-aware pick ---
// Git for Windows ships no jq (docs/support-tiers.md promises /review and
// /ship run on a default install), so these run the real generated bash
// blocks with a PATH that holds only bun, git and tr, and a fake
// gstack-next-version under a temporary HOME.

const ROOT = join(import.meta.dir, "..");

const queueFence = (file: string, heading: string): string => {
  const section = between(readFileSync(join(ROOT, file), "utf8"), heading);
  const fence = /```bash\n([\s\S]*?)\n[ \t]*```/.exec(section);
  if (!fence) throw new Error(`no bash fence after ${heading} in ${file}`);
  return fence[1].replace(/^ {3}/gm, "");
};

const writeShim = (bin: string, name: string, target: string) =>
  writeFileSync(join(bin, name), `#!/bin/sh\nexec "${target.replace(/\\/g, "/")}" "$@"\n`, { mode: 0o755 });

const runQueueBlock = (script: string, queue: string | null, evalFails = false) => {
  const home = mkdtempSync(join(tmpdir(), "queue-home-"));
  try {
    const bin = join(home, "shim");
    mkdirSync(bin);
    for (const tool of ["git", "tr"]) {
      const target = Bun.which(tool);
      if (!target) throw new Error(`${tool} is not on PATH`);
      writeShim(bin, tool, target);
    }
    writeShim(bin, "bun", process.execPath);
    if (evalFails) {
      // `bun run` (the queue tool) still works; only the inline `bun -e` reader dies silently.
      const bun = process.execPath.replace(/\\/g, "/");
      writeFileSync(join(bin, "bun"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = -e ] && exit 1; done\nexec "${bun}" "$@"\n`, { mode: 0o755 });
    }
    const tools = join(home, ".claude", "skills", "gstack", "bin");
    mkdirSync(tools, { recursive: true });
    const body = queue === null ? "process.exit(1);" : `process.stdout.write(${JSON.stringify(queue)});`;
    writeFileSync(join(tools, "gstack-next-version"), `#!/usr/bin/env bun\n${body}\n`);
    // bash itself is found on the normal PATH; the block then runs with only the shims.
    const restricted = `PATH="$(cd "$QUEUE_SHIM_DIR" && pwd)"\n${script}`;
    const env = { ...process.env, HOME: home, QUEUE_SHIM_DIR: bin };
    return runBashScript(restricted, { cwd: dir, env, timeout: 60_000 });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

const reviewQueue = (queue: string | null, evalFails = false) => {
  const block = queueFence("review/SKILL.md", "## Step 3.4: Workspace-aware queue status");
  const r = runQueueBlock(
    `${block}\nprintf 'NEXT_SLOT=[%s] CLAIMED_COUNT=[%s] OFFLINE=[%s]\n' "$NEXT_SLOT" "$CLAIMED_COUNT" "$OFFLINE"\n`,
    queue,
    evalFails,
  );
  return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
};

const shipQueue = (queue: string | null, evalFails = false) => {
  const block = queueFence("ship/SKILL.md", "**Queue-aware pick:**").replace(/<base>/g, "main");
  const r = runQueueBlock(
    `BUMP_LEVEL=patch\nBASE_VERSION=1.0.0.0\n${block}\nprintf 'CANDIDATE_VERSION=[%s]\n' "$CANDIDATE_VERSION"\n`,
    queue,
    evalFails,
  );
  return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
};

const reviewCases: Array<[string, string | null, string]> = [
  ["a normal queue", '{"offline":false,"version":"1.2.3.4","claimed":[{"pr":1},{"pr":2}]}', "NEXT_SLOT=[1.2.3.4] CLAIMED_COUNT=[2] OFFLINE=[false]"],
  ["the offline fallback when the tool fails", null, "NEXT_SLOT=[] CLAIMED_COUNT=[0] OFFLINE=[true]"],
  ["a queue without claimed", '{"offline":false,"version":"1.0.0.1"}', "NEXT_SLOT=[1.0.0.1] CLAIMED_COUNT=[0] OFFLINE=[false]"],
  ["a null claimed", '{"offline":false,"version":"1.0.0.1","claimed":null}', "NEXT_SLOT=[1.0.0.1] CLAIMED_COUNT=[0] OFFLINE=[false]"],
  ["a null version", '{"offline":false,"version":null,"claimed":[{"pr":7}]}', "NEXT_SLOT=[] CLAIMED_COUNT=[1] OFFLINE=[true]"],
  ["an empty version", '{"offline":false,"version":"","claimed":[]}', "NEXT_SLOT=[] CLAIMED_COUNT=[0] OFFLINE=[true]"],
  ["a non-string version", '{"offline":false,"version":5,"claimed":[]}', "NEXT_SLOT=[] CLAIMED_COUNT=[0] OFFLINE=[true]"],
  ["a JSON array", "[]", "NEXT_SLOT=[] CLAIMED_COUNT=[0] OFFLINE=[true]"],
  ["a whitespace version", '{"offline":false,"version":" ","claimed":[]}', "NEXT_SLOT=[] CLAIMED_COUNT=[0] OFFLINE=[true]"],
  ["a version with a newline", '{"offline":false,"version":"1.2.3\\nx","claimed":[]}', "NEXT_SLOT=[] CLAIMED_COUNT=[0] OFFLINE=[true]"],
  ["malformed output", "not json", "NEXT_SLOT=[] CLAIMED_COUNT=[0] OFFLINE=[true]"],
  ["empty output", "", "NEXT_SLOT=[] CLAIMED_COUNT=[0] OFFLINE=[true]"],
  ["a JSON value that is not an object", "5", "NEXT_SLOT=[] CLAIMED_COUNT=[0] OFFLINE=[true]"],
];

for (const [name, queue, expected] of reviewCases) {
  test(`/review Step 3.4 reads ${name} without jq`, () => {
    expect(reviewQueue(queue)).toEqual({ status: 0, stdout: expected, stderr: "" });
  });
}

test("/review Step 3.4 skips the queue line when the inline reader itself fails", () => {
  const r = reviewQueue('{"offline":false,"version":"1.2.3.4","claimed":[]}', true);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain("OFFLINE=[true]");
});

const shipCases: Array<[string, string | null, string]> = [
  ["an online candidate", '{"offline":false,"version":"1.0.1.0","claimed":[]}', "1.0.1.0"],
  ["an offline git-fallback candidate", '{"offline":true,"fallback":"git","version":"1.0.1.0"}', "1.0.1.0"],
  ["the offline fallback when the tool fails", null, ""],
  ["a null version", '{"offline":false,"version":null}', ""],
  ["a non-string version", '{"offline":false,"version":5}', ""],
  ["malformed output", "not json", ""],
  ["empty output", "", ""],
  ["a JSON array", "[]", ""],
];

test("/ship queue-aware pick yields no candidate when the inline reader itself fails", () => {
  expect(shipQueue('{"offline":false,"version":"1.0.1.0"}', true)).toEqual({ status: 0, stdout: "CANDIDATE_VERSION=[]", stderr: "" });
});

for (const [name, queue, expected] of shipCases) {
  test(`/ship queue-aware pick reads ${name} without jq`, () => {
    expect(shipQueue(queue)).toEqual({ status: 0, stdout: `CANDIDATE_VERSION=[${expected}]`, stderr: "" });
  });
}

test("no host's /review or /ship queue block calls jq", () => {
  expectAbsent(queueFence("review/SKILL.md", "## Step 3.4: Workspace-aware queue status"), [/\bjq\b/], "review/SKILL.md Step 3.4");
  for (const host of ["claude", "agy", "codex", "factory"]) {
    const file = `test/fixtures/golden/${host}-ship-SKILL.md`;
    expectAbsent(queueFence(file, "**Queue-aware pick:**"), [/\bjq\b/], file);
  }
  expectAbsent(queueFence("ship/SKILL.md", "**Queue-aware pick:**"), [/\bjq\b/], "ship/SKILL.md");
});
