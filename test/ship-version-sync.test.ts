// /ship Step 12: VERSION ↔ package.json drift detection + repair.
// Mirrors the bash blocks in ship/SKILL.md.tmpl Step 12. When the template
// changes, update both sides together.
//
// Coverage gap: node-absent + bun-present path. Simulating "no node" in-process
// is flaky across dev machines; covered by manual spot-check + CI running on
// bun-only images if/when we add them.

import { test, expect, beforeEach, afterEach } from "bun:test";
import { execSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { between, expectAbsent, expectMentions, expectTokens } from './helpers/prompt-structure';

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
  const ship = readFileSync(join(import.meta.dir, '../ship/sections/release-prep.md'), 'utf8');
  const version = ship.slice(ship.indexOf('## Step 12:'), ship.indexOf('## Step 14:')).replace(/\s+/g, ' ');
  expect(version).toMatch(/DRIFT_STALE_PKG[^\n]+repair[^\n]+reclassify[^\n]+ALREADY_BUMPED[^\n]+queue/);
  expect(version).toContain('--current-version "$BASE_VERSION"');
  expect(version).toContain('CANDIDATE_VERSION');
  expect(version).toMatch(/keep[^\n]+NEW_VERSION[^\n]+currentVersion/);
});

test("rendered queue dispatch preserves offline git candidates without empty fallback fallthrough", () => {
  const ship = readFileSync(join(import.meta.dir, '../ship/sections/release-prep.md'), 'utf8');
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
  const ship = readFileSync(join(import.meta.dir, "../ship/sections/release-prep.md"), "utf8");
  const changelog = readFileSync(join(import.meta.dir, "../ship/sections/changelog.md"), "utf8");
  const step12 = ship.slice(ship.indexOf("## Step 12:"), ship.indexOf("## Step 14:")).replace(/\s+/g, " ");
  const prBody = readFileSync(join(import.meta.dir, "../ship/sections/pr-body.md"), "utf8");
  const step18 = prBody.slice(prBody.indexOf("### Prepare the title (Step 18)"), prBody.indexOf("## Step 19:")).replace(/\s+/g, " ");
  expect(step18.length).toBeGreaterThan(0);
  const classifyCmd = step12.match(/bun --no-env-file --config=\/dev\/null --tsconfig-override=\/dev\/null run \S+gstack-version-bump classify --base <base>/);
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
  const ship = readFileSync(join(import.meta.dir, "../ship/sections/release-prep.md"), "utf8");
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
  const ship = readFileSync(join(import.meta.dir, "../ship/sections/release-prep.md"), "utf8");
  const step12 = ship.slice(ship.indexOf("## Step 12:"), ship.indexOf("## Step 14:"));
  const cmd = step12.match(/bun --no-env-file --config=\/dev\/null --tsconfig-override=\/dev\/null run \S+\/bin\/gstack-version-bump write [^\n]+/)?.[0];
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

// --- Queue-status blocks run without jq (Git for Windows default install) ---

const REPO_ROOT = resolve(import.meta.dir, "..");
const REVIEW_QUEUE_HEADING = "## Step 3.4: Workspace-aware queue status";
const SHIP_QUEUE_HEADING = "**Queue-aware pick:**";

function extractQueueFence(relPath: string, heading: string): string {
  const doc = readFileSync(join(REPO_ROOT, relPath), "utf8");
  const at = doc.indexOf(heading);
  expect(at, `${relPath} missing heading ${heading}`).toBeGreaterThanOrEqual(0);
  const match = doc.slice(at).match(/```bash\n([\s\S]*?)\n[ \t]*```/);
  expect(match, `${relPath} missing bash fence after ${heading}`).not.toBeNull();
  return match![1];
}

function resolveRealGit(): string {
  const execPath = spawnSync("git", ["--exec-path"], {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (execPath.status === 0) {
    const candidate = join(execPath.stdout.trim(), "git");
    if (existsSync(candidate)) return candidate;
  }
  const resolved = Bun.which("git");
  if (!resolved) throw new Error("required test binary not found on PATH: git");
  return resolved;
}

function buildNoJqBinDir(root: string): string {
  const binDir = join(root, "no-jq-bin");
  mkdirSync(binDir, { recursive: true });
  symlinkSync(process.execPath, join(binDir, "bun"));
  symlinkSync(resolveRealGit(), join(binDir, "git"));
  for (const cmd of ["sh", "bash", "tr"]) {
    const resolved = Bun.which(cmd);
    if (!resolved) throw new Error(`required test binary not found on PATH: ${cmd}`);
    symlinkSync(resolved, join(binDir, cmd));
  }
  return binDir;
}

function seedQueueRepo(repoDir: string, headVersion: string | null): void {
  mkdirSync(repoDir, { recursive: true });
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: repoDir, encoding: "utf8", timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test User");
  git("config", "user.email", "test@example.com");
  writeFileSync(join(repoDir, "VERSION"), "1.0.0.0\n");
  git("add", "VERSION");
  git("commit", "-q", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  if (headVersion === null) {
    rmSync(join(repoDir, "VERSION"));
    git("add", "-A");
    git("commit", "-q", "-m", "drop version");
  } else {
    writeFileSync(join(repoDir, "VERSION"), `${headVersion}\n`);
    git("add", "VERSION");
    git("commit", "-q", "-m", "bump");
  }
}

function runQueueFenceWithoutJq(
  block: string,
  queueOutput: string | null,
  headVersion: string | null = "1.2.3.4",
): { status: number | null; stdout: string; stderr: string; args: string[] } {
  const work = mkdtempSync(join(tmpdir(), "ship-no-jq-"));
  try {
    const binDir = buildNoJqBinDir(work);
    const homeDir = join(work, "home");
    const repoDir = join(work, "repo");
    const argsFile = join(work, "next-version-args.json");
    const stubPath = join(work, "next-version-stub.ts");
    mkdirSync(homeDir, { recursive: true });
    seedQueueRepo(repoDir, headVersion);
    writeFileSync(
      stubPath,
      [
        'import { writeFileSync } from "node:fs";',
        'writeFileSync(process.env.ARGS_FILE!, JSON.stringify(process.argv.slice(2)));',
        'if (process.env.FAKE_QUEUE_FAIL === "1") process.exit(1);',
        'process.stdout.write((process.env.FAKE_QUEUE_JSON ?? "") + "\\n");',
      ].join("\n") + "\n",
    );
    const script = block
      .replaceAll("<base>", "main")
      .replace(/\S+\/bin\/gstack-next-version/g, stubPath);
    const env: Record<string, string> = {
      PATH: binDir,
      HOME: homeDir,
      ARGS_FILE: argsFile,
      ...(queueOutput === null ? { FAKE_QUEUE_FAIL: "1" } : { FAKE_QUEUE_JSON: queueOutput }),
    };
    const jqProbe = spawnSync(join(binDir, "bash"), ["-c", "command -v jq"], {
      cwd: repoDir,
      env,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(jqProbe.status).not.toBe(0);
    const gitProbe = spawnSync(join(binDir, "bash"), ["-c", "git --version"], {
      cwd: repoDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(gitProbe.status, `git failed under restricted PATH: ${gitProbe.stderr}`).toBe(0);
    const res = spawnSync(join(binDir, "bash"), ["-c", script], {
      cwd: repoDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 30_000,
    });
    const args = existsSync(argsFile) ? (JSON.parse(readFileSync(argsFile, "utf8")) as string[]) : [];
    return {
      status: res.status,
      stdout: res.stdout.trimEnd(),
      stderr: res.stderr,
      args,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const QUEUE_CASES: Array<[string, string | null, string]> = [
  [
    "an online queue reply",
    '{"branch_version":"1.2.3.4","version":"1.2.4.0","claimed_count":2,"offline":false}',
    '{"branch_version":"1.2.3.4","version":"1.2.4.0","claimed_count":2,"offline":false}',
  ],
  ["the offline fallback when gstack-next-version fails", null, '{"offline":true}'],
  ["malformed non-JSON output", "not json", "not json"],
];

for (const [label, queueOutput, expectedJson] of QUEUE_CASES) {
  test(`/review Step 3.4 runs cleanly without jq for ${label}`, () => {
    const block = extractQueueFence("review/sections/full-workflow.md", REVIEW_QUEUE_HEADING);
    const res = runQueueFenceWithoutJq(block, queueOutput, "1.2.3.4");
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe(expectedJson);
    expect(res.args).toEqual(["--base", "main", "--bump", "patch", "--summary"]);
  });

  test(`/gstack-ship queue-aware pick runs cleanly without jq for ${label}`, () => {
    const block = `BUMP_LEVEL=patch\nBASE_VERSION=1.0.0.0\n${extractQueueFence("ship/sections/release-prep.md", SHIP_QUEUE_HEADING)}`;
    const res = runQueueFenceWithoutJq(block, queueOutput);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe(expectedJson);
    expect(res.args).toEqual(["--base", "main", "--bump", "patch", "--current-version", "1.0.0.0", "--ship-summary"]);
  });
}

test("/review Step 3.4 and /gstack-ship Step 12.3 run end-to-end with real gstack-next-version without jq and redact sensitive fields", () => {
  const work = mkdtempSync(join(tmpdir(), "review-summary-e2e-"));
  try {
    const binDir = buildNoJqBinDir(work);
    const homeDir = join(work, "home");
    const repoDir = join(work, "repo");
    mkdirSync(homeDir, { recursive: true });
    seedQueueRepo(repoDir, "1.0.1.0");
    const git = (...args: string[]) => {
      const r = spawnSync("git", args, { cwd: repoDir, encoding: "utf8", timeout: 30_000 });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    };
    git("remote", "add", "origin", "https://github.com/example/demo.git");
    const siblingDir = join(work, "secret-sibling-dir-4410", "wt");
    git("worktree", "add", "-q", "-b", "secret-sibling-branch-4410", siblingDir);
    writeFileSync(join(siblingDir, "VERSION"), "1.0.2.0\n");
    const sibCommit = spawnSync(
      "git",
      ["-c", "user.name=Test User", "-c", "user.email=test@example.com", "commit", "-qam", "sib"],
      { cwd: siblingDir, encoding: "utf8", timeout: 30_000 },
    );
    if (sibCommit.status !== 0) throw new Error(`sibling commit failed: ${sibCommit.stderr}`);

    const goodB64 = Buffer.from("1.0.1.0\n").toString("base64");
    const badB64 = Buffer.from("CANARY_OTHER_PR_MALFORMED_4410\n").toString("base64");
    writeFileSync(
      join(binDir, "gh"),
      `#!/bin/sh
case "$1 $2" in
  "pr list")
    printf '%s\n' '[{"number":50,"headRefName":"feat-good","headRepositoryOwner":{"login":"example"},"url":"https://github.com/example/demo/pull/50","isDraft":false},{"number":51,"headRefName":"feat-bad","headRepositoryOwner":{"login":"example"},"url":"https://github.com/example/demo/pull/51","isDraft":false}]'
    exit 0
    ;;
  "auth status")
    exit 0
    ;;
  "repo view")
    printf '%s\n' 'example'
    exit 0
    ;;
  "api "*)
    case "$*" in
      *ref=feat-good*) printf '%s\n' "${goodB64}"; exit 0 ;;
      *ref=feat-bad*) printf '%s\n' "${badB64}"; exit 0 ;;
    esac
    exit 1
    ;;
  *)
    exit 1
    ;;
esac
`,
      { mode: 0o755 },
    );

    const block = extractQueueFence("review/sections/full-workflow.md", REVIEW_QUEUE_HEADING);
    const realNextVer = join(REPO_ROOT, "bin", "gstack-next-version");
    const script = block
      .replaceAll("<base>", "main")
      .replace(/\S+\/bin\/gstack-next-version/g, realNextVer);
    const res = spawnSync(join(binDir, "bash"), ["-c", script], {
      cwd: repoDir,
      env: { PATH: binDir, HOME: homeDir },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toBe("");
    const parsed = JSON.parse(res.stdout);
    expect(Object.keys(parsed).sort()).toEqual(["branch_version", "claimed_count", "offline", "version"]);
    expect(parsed).toEqual({
      branch_version: "1.0.1.0",
      version: "1.0.3.0",
      claimed_count: 1,
      offline: false,
    });
    expect(res.stdout).not.toContain("secret-sibling-dir-4410");
    expect(res.stdout).not.toContain("secret-sibling-branch-4410");
    expect(res.stdout).not.toContain("CANARY_OTHER_PR_MALFORMED_4410");

    const shipBlock = `BUMP_LEVEL=patch\nBASE_VERSION=1.0.0.0\n${extractQueueFence("ship/sections/release-prep.md", SHIP_QUEUE_HEADING)}`;
    const shipScript = shipBlock
      .replaceAll("<base>", "main")
      .replace(/\S+\/bin\/gstack-next-version/g, realNextVer);
    const shipRes = spawnSync(join(binDir, "bash"), ["-c", shipScript], {
      cwd: repoDir,
      env: { PATH: binDir, HOME: homeDir },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(shipRes.status, shipRes.stderr).toBe(0);
    expect(shipRes.stderr).toBe("");
    const shipParsed = JSON.parse(shipRes.stdout);
    expect(shipParsed).toEqual({
      version: "1.0.3.0",
      offline: false,
      fallback: null,
      complete: true,
      unknown_claims: [],
      claimed: [{ pr: 50, version: "1.0.1.0" }],
      active_siblings: [{ version: "1.0.2.0" }],
      warnings: ["PR #51: VERSION is malformed"],
    });
    expect(shipRes.stdout).not.toContain("secret-sibling-dir-4410");
    expect(shipRes.stdout).not.toContain("secret-sibling-branch-4410");
    expect(shipRes.stdout).not.toContain("feat-good");
    expect(shipRes.stdout).not.toContain("feat-bad");
    expect(shipRes.stdout).not.toContain("CANARY_OTHER_PR_MALFORMED_4410");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("/review Step 3.4 documents the summary JSON fields and skip rule", () => {
  const rules = between(
    readFileSync(join(REPO_ROOT, "review/sections/full-workflow.md"), "utf8"),
    REVIEW_QUEUE_HEADING,
    "Compare versions numerically",
  ).replace(/\s+/g, " ");
  expectTokens(
    rules,
    ["BRANCH_VERSION", "`branch_version`", "NEXT_SLOT", "`version`", "CLAIMED_COUNT", "`claimed_count`"],
    "review Step 3.4",
  );
  expectMentions(
    rules,
    [["skip", "offline", "false", "branch_version", "version", "dotted-number"]],
    "review Step 3.4 skip rule",
  );
  expectAbsent(extractQueueFence("review/sections/full-workflow.md", REVIEW_QUEUE_HEADING), [/BRANCH_VERSION=/], "review Step 3.4 fence");
});

test("/gstack-ship Qualify first names CANDIDATE_VERSION from the printed JSON", () => {
  const ship = readFileSync(join(REPO_ROOT, "ship/sections/release-prep.md"), "utf8");
  const qualify = between(ship, "**Qualify first:**", "**Incomplete**").replace(/\s+/g, " ");
  expectTokens(qualify, ["CANDIDATE_VERSION", "`version`"], "ship Qualify first");
});

test("no /review or /gstack-ship queue block calls jq across generated docs and host goldens", () => {
  expectAbsent(extractQueueFence("review/sections/full-workflow.md", REVIEW_QUEUE_HEADING), [/\bjq\b/], "review/sections/full-workflow.md Step 3.4");
  expectAbsent(extractQueueFence("ship/sections/release-prep.md", SHIP_QUEUE_HEADING), [/\bjq\b/], "ship/sections/release-prep.md Step 12");
  for (const host of ["claude", "agy", "codex", "factory"]) {
    const golden = `test/fixtures/golden/${host}-ship-SKILL.md`;
    const body = readFileSync(join(REPO_ROOT, golden), "utf8");
    if (body.includes(SHIP_QUEUE_HEADING)) {
      expectAbsent(extractQueueFence(golden, SHIP_QUEUE_HEADING), [/\bjq\b/], golden);
    } else {
      expect(body).toContain("sections/release-prep.md");
      expectAbsent(body, [/\bjq\b/], golden);
    }
  }
});


