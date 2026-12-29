// Pure-function tests for bin/gstack-next-version.
// Covers the version arithmetic and slot-picking logic. Subprocess paths
// (gh/glab/git) are covered by the integration test at the bottom (skipped
// when the relevant CLI isn't available).

import { test, expect, describe } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseVersion,
  fmtVersion,
  bumpVersion,
  cmpVersion,
  versionWidth,
  extractVersion,
  pickNextSlot,
  markActiveSiblings,
  resolveVersionPath,
  fetchGitClaimed,
  fetchGithubClaimed,
  buildSummaryOutput,
  buildShipSummaryOutput,
  sanitizeShipWarning,
  normalizeValidatedVersion,
  VERSION_FETCH_TIMEOUT_MS,
} from "../bin/gstack-next-version";

describe("parseVersion", () => {
  test("accepts 4-digit semver", () => {
    expect(parseVersion("1.6.3.0")).toEqual([1, 6, 3, 0]);
    expect(parseVersion("0.0.0.0")).toEqual([0, 0, 0, 0]);
    expect(parseVersion("99.99.99.99")).toEqual([99, 99, 99, 99]);
  });

  test("trims whitespace", () => {
    expect(parseVersion("  1.2.3.4  \n")).toEqual([1, 2, 3, 4]);
  });

  test("accepts 3-digit semver, padding the micro slot (#2501)", () => {
    // 3-digit repos (a package.json holding plain semver) used to fail parsing
    // outright, which exited this CLI 2 on EVERY run — and since this CLI is
    // the queue-collision check, /ship then fell back to naive local
    // arithmetic and duplicate version slots shipped silently. The pad keeps
    // comparison uniform; versionWidth narrows output back.
    expect(parseVersion("0.99.2")).toEqual([0, 99, 2, 0]);
    expect(parseVersion("1.2.3")).toEqual([1, 2, 3, 0]);
    expect(versionWidth("0.99.2")).toBe(3);
    expect(versionWidth("1.6.3.0")).toBe(4);
  });

  test("rejects malformed", () => {
    expect(parseVersion("1.2")).toBeNull();
    expect(parseVersion("1.2.3.4.5")).toBeNull();
    expect(parseVersion("v1.2.3.4")).toBeNull();
    expect(parseVersion("")).toBeNull();
    expect(parseVersion("not-a-version")).toBeNull();
    expect(parseVersion("1.2.3.x")).toBeNull();
  });
});

describe("3-digit repos keep their width (#2501)", () => {
  test("formatting narrows to the repo's own width", () => {
    expect(fmtVersion([0, 99, 3, 0], 3)).toBe("0.99.3");
    expect(fmtVersion([0, 99, 3, 0], 4)).toBe("0.99.3.0");
    expect(fmtVersion([0, 99, 3, 0])).toBe("0.99.3.0"); // default stays 4-digit
  });

  test("micro is carried out as patch when there is no micro component", () => {
    // /ship auto-picks MICRO by default. Erroring would make it unusable in
    // every 3-digit repo; a no-op would be worse — it would write back the
    // version it started with and claim a slot already taken.
    expect(bumpVersion([0, 99, 2, 0], "micro", 3)).toEqual([0, 99, 3, 0]);
    expect(bumpVersion([0, 99, 2, 0], "patch", 3)).toEqual([0, 99, 3, 0]);
    expect(bumpVersion([0, 99, 2, 3], "micro", 4)).toEqual([0, 99, 2, 4]); // 4-digit unchanged
  });

  test("slot picking stays inside the repo's width", () => {
    const { version } = pickNextSlot([0, 99, 2, 0], [[0, 99, 5, 0]], "patch", 3);
    expect(fmtVersion(version, 3)).toBe("0.99.6");
  });
});

describe("extractVersion (#2501)", () => {
  test("reads .version when the version-path is a package.json", () => {
    const pkg = JSON.stringify({ name: "frontend", version: "0.99.2", private: true });
    expect(extractVersion(pkg, "frontend/package.json")).toBe("0.99.2");
    expect(extractVersion(pkg, "deep/nested/package.json")).toBe("0.99.2");
  });

  test("reads raw text for a plain VERSION file", () => {
    expect(extractVersion("1.6.3.0\n", "VERSION")).toBe("1.6.3.0");
    expect(extractVersion("  1.6.3.0  ", "version/CURRENT")).toBe("1.6.3.0");
  });

  test("a JSON path that isn't valid JSON yields empty, not garbage", () => {
    // The old readers ran a package.json through a whitespace strip and handed
    // the caller '{"name":"frontend",...' as if it were a version. Empty lets
    // callers fall back loudly.
    expect(extractVersion("{ not json", "package.json")).toBe("");
    expect(extractVersion(JSON.stringify({ name: "x" }), "package.json")).toBe("");
  });
});

describe("bumpVersion", () => {
  test("major zeros everything right", () => {
    expect(bumpVersion([1, 6, 3, 0], "major")).toEqual([2, 0, 0, 0]);
    expect(bumpVersion([1, 6, 3, 7], "major")).toEqual([2, 0, 0, 0]);
  });
  test("minor zeros patch+micro", () => {
    expect(bumpVersion([1, 6, 3, 0], "minor")).toEqual([1, 7, 0, 0]);
    expect(bumpVersion([1, 6, 3, 7], "minor")).toEqual([1, 7, 0, 0]);
  });
  test("patch zeros micro", () => {
    expect(bumpVersion([1, 6, 3, 0], "patch")).toEqual([1, 6, 4, 0]);
    expect(bumpVersion([1, 6, 3, 7], "patch")).toEqual([1, 6, 4, 0]);
  });
  test("micro increments slot 4", () => {
    expect(bumpVersion([1, 6, 3, 0], "micro")).toEqual([1, 6, 3, 1]);
    expect(bumpVersion([1, 6, 3, 7], "micro")).toEqual([1, 6, 3, 8]);
  });
});

describe("cmpVersion", () => {
  test("detects order", () => {
    expect(cmpVersion([1, 6, 3, 0], [1, 6, 3, 0])).toBe(0);
    expect(cmpVersion([1, 6, 4, 0], [1, 6, 3, 0])).toBeGreaterThan(0);
    expect(cmpVersion([1, 6, 3, 0], [1, 6, 4, 0])).toBeLessThan(0);
    expect(cmpVersion([2, 0, 0, 0], [1, 99, 99, 99])).toBeGreaterThan(0);
  });
});

describe("pickNextSlot (the heart of queue-aware allocation)", () => {
  const base: [number, number, number, number] = [1, 6, 3, 0];

  test("happy path — no claims, clean bump", () => {
    const r = pickNextSlot(base, [], "minor");
    expect(fmtVersion(r.version)).toBe("1.7.0.0");
    expect(r.reason).toMatch(/no collision/);
  });

  test("collision — one PR claims the next slot, bump past", () => {
    const r = pickNextSlot(base, [[1, 7, 0, 0]], "minor");
    expect(fmtVersion(r.version)).toBe("1.8.0.0");
    expect(r.reason).toMatch(/bumped past/);
  });

  test("multi-collision — two PRs claim sequential slots", () => {
    const r = pickNextSlot(base, [[1, 7, 0, 0], [1, 8, 0, 0]], "minor");
    expect(fmtVersion(r.version)).toBe("1.9.0.0");
  });

  test("collision cross-level — queued MINOR bumps past my PATCH", () => {
    // Queue has 1.7.0.0 (minor), my bump is patch. I should land at 1.7.1.0
    // (patch relative to the highest claim).
    const r = pickNextSlot(base, [[1, 7, 0, 0]], "patch");
    expect(fmtVersion(r.version)).toBe("1.7.1.0");
  });

  test("claims below base are ignored", () => {
    const r = pickNextSlot(base, [[1, 5, 0, 0], [1, 6, 2, 0]], "patch");
    expect(fmtVersion(r.version)).toBe("1.6.4.0");
    expect(r.reason).toMatch(/no collision/);
  });

  test("claims equal to base are treated as no-claim", () => {
    // The caller is expected to pre-filter base-equal claims out, but even if
    // one slipped through, we don't want to inflate past it.
    const r = pickNextSlot(base, [], "micro");
    expect(fmtVersion(r.version)).toBe("1.6.3.1");
  });

  test("major collision — competing majors", () => {
    const r = pickNextSlot(base, [[2, 0, 0, 0]], "major");
    expect(fmtVersion(r.version)).toBe("3.0.0.0");
  });

  test("unsorted claims still resolve correctly", () => {
    const r = pickNextSlot(base, [[1, 9, 0, 0], [1, 7, 0, 0], [1, 8, 0, 0]], "minor");
    expect(fmtVersion(r.version)).toBe("1.10.0.0");
  });
});

describe("markActiveSiblings", () => {
  const base: [number, number, number, number] = [1, 6, 3, 0];
  const now = Math.floor(Date.now() / 1000);

  test("flags siblings that are ahead of base AND recent AND have no PR", () => {
    const siblings = [
      { path: "/a", branch: "feat/alpha", version: "1.7.0.0", last_commit_ts: now - 60, has_open_pr: false, is_active: false },
    ];
    const r = markActiveSiblings(siblings, base);
    expect(r[0].is_active).toBe(true);
  });

  test("does not flag siblings with open PRs (already in the queue)", () => {
    const siblings = [
      { path: "/a", branch: "feat/alpha", version: "1.7.0.0", last_commit_ts: now - 60, has_open_pr: true, is_active: false },
    ];
    expect(markActiveSiblings(siblings, base)[0].is_active).toBe(false);
  });

  test("does not flag stale siblings (commit > 24h old)", () => {
    const siblings = [
      { path: "/a", branch: "feat/alpha", version: "1.7.0.0", last_commit_ts: now - 25 * 3600, has_open_pr: false, is_active: false },
    ];
    expect(markActiveSiblings(siblings, base)[0].is_active).toBe(false);
  });

  test("does not flag siblings at or below base", () => {
    const siblings = [
      { path: "/a", branch: "feat/alpha", version: "1.6.3.0", last_commit_ts: now - 60, has_open_pr: false, is_active: false },
      { path: "/b", branch: "feat/beta", version: "1.5.0.0", last_commit_ts: now - 60, has_open_pr: false, is_active: false },
    ];
    const r = markActiveSiblings(siblings, base);
    expect(r[0].is_active).toBe(false);
    expect(r[1].is_active).toBe(false);
  });
});

describe("resolveVersionPath (monorepo VERSION-path support)", () => {
  test("CLI flag wins over everything", () => {
    const dir = mkdtempSync(join(tmpdir(), "nextver-"));
    try {
      mkdirSync(join(dir, ".gstack"));
      writeFileSync(join(dir, ".gstack", "version-path"), "config/VERSION\n");
      expect(resolveVersionPath("flag/path/VERSION", dir)).toBe("flag/path/VERSION");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(".gstack/version-path config is picked up", () => {
    const dir = mkdtempSync(join(tmpdir(), "nextver-"));
    try {
      mkdirSync(join(dir, ".gstack"));
      writeFileSync(join(dir, ".gstack", "version-path"), "Tinas Second Brain/health-tracker/VERSION\n");
      expect(resolveVersionPath(undefined, dir)).toBe("Tinas Second Brain/health-tracker/VERSION");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("trims whitespace and ignores blank lines after the first", () => {
    const dir = mkdtempSync(join(tmpdir(), "nextver-"));
    try {
      mkdirSync(join(dir, ".gstack"));
      writeFileSync(join(dir, ".gstack", "version-path"), "  apps/web/VERSION  \n\n# comment-ish line\n");
      expect(resolveVersionPath(undefined, dir)).toBe("apps/web/VERSION");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("empty config file falls back to default VERSION", () => {
    const dir = mkdtempSync(join(tmpdir(), "nextver-"));
    try {
      mkdirSync(join(dir, ".gstack"));
      writeFileSync(join(dir, ".gstack", "version-path"), "\n");
      expect(resolveVersionPath(undefined, dir)).toBe("VERSION");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("missing config file falls back to default VERSION", () => {
    const dir = mkdtempSync(join(tmpdir(), "nextver-"));
    try {
      expect(resolveVersionPath(undefined, dir)).toBe("VERSION");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("empty override string falls back to config/default", () => {
    // Defensive: "" should NOT win over config — only a non-empty CLI arg should.
    const dir = mkdtempSync(join(tmpdir(), "nextver-"));
    try {
      mkdirSync(join(dir, ".gstack"));
      writeFileSync(join(dir, ".gstack", "version-path"), "subproj/VERSION\n");
      expect(resolveVersionPath("", dir)).toBe("subproj/VERSION");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Fixture-repo coverage for the default-base detection chain in parseArgs:
// origin/HEAD symbolic-ref → origin/main probe → origin/master probe →
// literal "main". No --base and no --current-version are passed, so the
// detected base is observable through base_version: each fixture branch
// carries a distinct VERSION and readBaseVersion does
// `git show origin/<detected-base>:VERSION`.
describe("default-base detection (no --base)", () => {
  const SCRIPT = join(import.meta.dir, "..", "bin", "gstack-next-version");
  // Point git at a nonexistent global/system config so operator settings
  // (init.defaultBranch, commit.gpgsign, hooks, ...) can't leak into fixtures.
  const noCfg = join(mkdtempSync(join(tmpdir(), "nextver-gitcfg-")), "empty");
  const GIT_ENV = {
    ...process.env,
    GIT_CONFIG_GLOBAL: noCfg,
    GIT_CONFIG_SYSTEM: noCfg,
    GIT_AUTHOR_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.com",
    GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.com",
  };

  function git(cwd: string, ...args: string[]): void {
    execFileSync("git", args, { cwd, env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] });
  }

  // Origin repo whose branches each hold a distinct VERSION, plus a clone
  // (the clone is the repo the CLI runs in).
  function makeClone(branches: Array<[name: string, version: string]>): { root: string; clone: string } {
    const root = mkdtempSync(join(tmpdir(), "nextver-base-"));
    const origin = join(root, "origin");
    mkdirSync(origin);
    git(origin, "init", "-q", "-b", branches[0][0]);
    for (let i = 0; i < branches.length; i++) {
      const [name, version] = branches[i];
      if (i > 0) git(origin, "checkout", "-q", "-b", name);
      writeFileSync(join(origin, "VERSION"), `${version}\n`);
      git(origin, "add", "VERSION");
      git(origin, "commit", "-q", "--no-gpg-sign", "-m", `VERSION ${version}`);
    }
    git(root, "clone", "-q", "origin", "clone");
    return { root, clone: join(root, "clone") };
  }

  function runWithoutBase(cwd: string): { exitCode: number; parsed: any } {
    const proc = Bun.spawnSync(
      ["bun", "run", SCRIPT, "--bump", "patch", "--workspace-root", "null"],
      { cwd, timeout: 30_000 },
    );
    const out = new TextDecoder().decode(proc.stdout);
    return { exitCode: proc.exitCode, parsed: JSON.parse(out) };
  }

  test("origin/HEAD symbolic-ref wins — resolves trunk even though origin/main exists", () => {
    const { root, clone } = makeClone([["main", "1.1.1.1"], ["trunk", "2.2.2.2"]]);
    try {
      git(clone, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
      const { exitCode, parsed } = runWithoutBase(clone);
      expect(exitCode).toBe(0);
      // trunk's VERSION, not main's — the rev-parse probes never ran.
      expect(parsed.base_version).toBe("2.2.2.2");
      expect(parsed.version).toBe("2.2.3.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("no origin/HEAD, no origin/main: the origin/master probe resolves master", () => {
    const { root, clone } = makeClone([["master", "3.3.3.3"]]);
    try {
      // Plain clones that never ran `git remote set-head` have no origin/HEAD.
      git(clone, "remote", "set-head", "origin", "--delete");
      const { exitCode, parsed } = runWithoutBase(clone);
      expect(exitCode).toBe(0);
      // Read at origin/master. The "main" literal fallback would have warned
      // and assumed 0.0.0.0 instead.
      expect(parsed.base_version).toBe("3.3.3.3");
      expect(parsed.version).toBe("3.3.4.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("neither origin/HEAD nor main/master: falls back to the 'main' literal", () => {
    const { root, clone } = makeClone([["develop", "4.4.4.4"]]);
    try {
      git(clone, "remote", "set-head", "origin", "--delete");
      const { exitCode, parsed } = runWithoutBase(clone);
      expect(exitCode).toBe(0);
      // base = literal "main"; origin/main doesn't exist, so readBaseVersion
      // warns and assumes 0.0.0.0 — which pins WHICH base the fallback chose.
      expect(parsed.base_version).toBe("0.0.0.0");
      expect(parsed.warnings.join("\n")).toContain("origin/main");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

// Integration smoke — only runs if gh is available and authenticated. Confirms
// the CLI executes end-to-end against real APIs without crashing.
describe("offline output contract (what /ship branches on, #2545)", () => {
  // /ship's Step 12 reads `.fallback` to decide whether the pick is
  // trustworthy when the PR queue is unreachable. That field is therefore
  // load-bearing prose-to-code coupling: if it silently stopped being emitted,
  // /ship would read undefined, treat the run as fully online, and lose the
  // "verify no sibling holds it" prompt.
  //
  // Both tests run the CLI in a LOCAL FIXTURE repo, never the checkout it
  // lives in: in the real checkout the git fallback does a live
  // `ls-remote origin` and reads the real branch census, which made this test
  // depend on the operator's network — and on a shallow CI clone it fetched
  // the remote's every branch (the shard-deadline hang fixed alongside this).
  const NEXTVER = join(import.meta.dir, "..", "bin", "gstack-next-version");

  function fixtureRepo(): { root: string; work: string } {
    const root = mkdtempSync(join(tmpdir(), "nextver-contract-"));
    // detectHost() sniffs "github.com" in the origin URL STRING before any
    // gh/glab auth probe — a bare origin at a path containing github.com
    // pins host:"github" identically on every machine (an auth-probe
    // fallthrough once made this test pass via glab locally and read
    // host:"unknown" on CI) while keeping ls-remote/fetch fully local.
    const bare = join(root, "github.com", "origin.git");
    mkdirSync(bare, { recursive: true });
    Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main", bare], { timeout: 30_000 });
    const work = join(root, "work");
    mkdirSync(work);
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: work, timeout: 30_000 });
    git("init", "-q", "-b", "main");
    writeFileSync(join(work, "VERSION"), "1.0.0.0\n");
    git("add", "-A");
    git("commit", "-qm", "v1.0.0.0 chore: base");
    git("remote", "add", "origin", bare);
    git("push", "-q", "origin", "main");
    return { root, work };
  }

  test("emits fallback:'git' and still returns a version when gh fails", async () => {
    // Stub `gh` always fails — what an expired token or an offline laptop
    // looks like from here. No origin remote → ls-remote fails fast and the
    // allocation comes from local refs, never the network.
    const stubDir = mkdtempSync(join(tmpdir(), "nextver-stubgh-"));
    const { root, work } = fixtureRepo();
    writeFileSync(join(stubDir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const proc = Bun.spawnSync(
      ["bun", "run", NEXTVER, "--base", "main",
       "--bump", "patch", "--current-version", "1.0.0.0", "--workspace-root", "null"],
      { cwd: work, env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}` }, timeout: 30_000 },
    );
    rmSync(stubDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    const out = JSON.parse(new TextDecoder().decode(proc.stdout));
    expect(out.host).toBe("github"); // pinned by the fixture's URL sniff, not auth probes
    expect(out.offline).toBe(true);
    expect(out.fallback).toBe("git");
    // The whole point: degraded queue view, NOT a degraded allocation.
    expect(out.version).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(out.warnings.join(" ")).toContain("allocated from git");
  }, 30000);

  test("online runs leave fallback null", async () => {
    // Stub `gh` SUCCEEDS (empty PR queue) — the online path asserted
    // deterministically instead of only when the operator happens to be
    // authed. Before this stub the test silently no-opped on CI.
    const stubDir = mkdtempSync(join(tmpdir(), "nextver-stubgh-ok-"));
    const { root, work } = fixtureRepo();
    writeFileSync(
      join(stubDir, "gh"),
      '#!/bin/sh\ncase "$1" in\n  pr) echo "[]" ;;\n  repo) echo "testowner" ;;\n  *) exit 0 ;;\nesac\n',
      { mode: 0o755 },
    );
    const proc = Bun.spawnSync(
      ["bun", "run", NEXTVER, "--base", "main",
       "--bump", "patch", "--current-version", "1.0.0.0", "--workspace-root", "null"],
      { cwd: work, env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}` }, timeout: 30_000 },
    );
    rmSync(stubDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    const out = JSON.parse(new TextDecoder().decode(proc.stdout));
    expect(out.host).toBe("github"); // pinned by the fixture's URL sniff, not auth probes
    expect(out.offline).toBe(false);
    expect(out.fallback).toBe(null);
    expect(out.version).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
  }, 30000);
});

describe("fetchGitClaimed (offline allocation — the anti-duplicate fallback, #2545)", () => {
  // Why this exists: when `gh pr list` failed, the util returned
  // `offline:true` with an EMPTY claim set and /ship's instruction was
  // "fall back to local BUMP_LEVEL arithmetic". Local arithmetic cannot see a
  // sibling's claim, so it re-allocated a version an open PR already held.
  // That produced two commits reading v0.1.57.0 on a downstream repo's main
  // (plus three earlier pairs found in the same audit). Git knows what the API
  // was asked for, so offline now degrades the QUEUE VIEW, not the ALLOCATION.
  function git(cwd: string, ...args: string[]) {
    return Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, timeout: 30_000 });
  }

  function fixture(): string {
    const dir = mkdtempSync(join(tmpdir(), "nextver-git-"));
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "VERSION"), "0.1.66.0\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "v0.1.66.0 chore: base");
    // A sibling PR branch that already claimed 0.1.67.0, present as a fetched
    // remote-tracking ref — which is the shape a real `git fetch` leaves.
    git(dir, "checkout", "-q", "-b", "sibling");
    writeFileSync(join(dir, "VERSION"), "0.1.67.0\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "v0.1.67.0 feat: sibling claimed this");
    const sha = new TextDecoder().decode(git(dir, "rev-parse", "HEAD").stdout).trim();
    git(dir, "checkout", "-q", "main");
    git(dir, "update-ref", "refs/remotes/origin/sibling", sha);
    git(dir, "update-ref", "refs/remotes/origin/main", "main");
    return dir;
  }

  test("finds a sibling branch's claim from remote-tracking refs", () => {
    const dir = fixture();
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      const warnings: string[] = [];
      const claims = fetchGitClaimed("main", "VERSION", warnings);
      const versions = claims.map((c) => c.version);
      expect(versions).toContain("0.1.67.0");
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the sibling's claim is enough to push the pick past it", () => {
    // The end-to-end consequence: with the claim visible, pickNextSlot lands
    // on 0.1.68.0 instead of re-issuing the sibling's 0.1.67.0.
    const dir = fixture();
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      const claims = fetchGitClaimed("main", "VERSION", []);
      const base = parseVersion("0.1.66.0")!;
      const claimed = claims
        .map((c) => parseVersion(c.version))
        .filter((v): v is [number, number, number, number] => v !== null)
        .filter((v) => cmpVersion(v, base) > 0);
      const { version } = pickNextSlot(base, claimed, "patch");
      expect(fmtVersion(version)).toBe("0.1.68.0");
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("also reports versions already shipped on the base", () => {
    // Catches a number that merged and was then re-picked — the VERSION file
    // alone cannot see that, because it only holds the newest value.
    const dir = fixture();
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      const claims = fetchGitClaimed("main", "VERSION", []);
      const shipped = claims.filter((c) => c.branch.startsWith("(shipped on"));
      expect(shipped.map((c) => c.version)).toContain("0.1.66.0");
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reads a JSON version-path on remote refs and keeps the branch's own width", () => {
    // A sibling repo pinned to frontend/package.json (#2501): its claim is the
    // JSON .version, not the whitespace-stripped file bytes.
    const dir = mkdtempSync(join(tmpdir(), "nextver-gitjson-"));
    const cwd = process.cwd();
    try {
      git(dir, "init", "-q", "-b", "main");
      mkdirSync(join(dir, "frontend"), { recursive: true });
      writeFileSync(join(dir, "frontend", "package.json"), JSON.stringify({ name: "f", version: "0.99.2" }, null, 2) + "\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "base");
      git(dir, "checkout", "-q", "-b", "sibling");
      writeFileSync(join(dir, "frontend", "package.json"), JSON.stringify({ name: "f", version: "0.99.3" }, null, 2) + "\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "sibling claim");
      const sha = new TextDecoder().decode(git(dir, "rev-parse", "HEAD").stdout).trim();
      git(dir, "checkout", "-q", "main");
      git(dir, "update-ref", "refs/remotes/origin/sibling", sha);
      process.chdir(dir);
      const claims = fetchGitClaimed("main", "frontend/package.json", []);
      expect(claims.map((c) => c.version)).toContain("0.99.3");
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("degrades to a warning, never a throw, outside a git repo", () => {
    const dir = mkdtempSync(join(tmpdir(), "nextver-nogit-"));
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      const warnings: string[] = [];
      const claims = fetchGitClaimed("main", "VERSION", warnings);
      expect(claims).toEqual([]);
      expect(warnings.length).toBeGreaterThan(0);
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fetchGitClaimed — non-mutating live remote query (ls-remote first)", () => {
  // The degraded git-fallback used to count EVERY remote-tracking ref on EVERY
  // remote: branches deleted on origin (stale local refs) and an unrelated
  // `upstream` remote's branches all inflated the claim set, pushing the
  // allocation past the real queue. `git ls-remote --heads origin` returns the
  // remote's LIVE branch list with zero local mutation — a path/file remote
  // answers it offline, which is exactly what these fixtures use.
  function git(cwd: string, ...args: string[]) {
    return Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, timeout: 30_000 });
  }

  // Local origin with: main (0.1.66.0), sibling (0.1.67.0, live claim), and
  // dead (0.1.98.0) — deleted on origin AFTER the clone, so the clone keeps a
  // stale refs/remotes/origin/dead. Plus a second remote's stale claim ref.
  function liveFixture(): { root: string; clone: string } {
    const root = mkdtempSync(join(tmpdir(), "nextver-lsremote-"));
    const origin = join(root, "origin");
    mkdirSync(origin);
    git(origin, "init", "-q", "-b", "main");
    writeFileSync(join(origin, "VERSION"), "0.1.66.0\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-qm", "v0.1.66.0 chore: base");
    git(origin, "checkout", "-q", "-b", "sibling");
    writeFileSync(join(origin, "VERSION"), "0.1.67.0\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-qm", "v0.1.67.0 feat: sibling claimed this");
    git(origin, "checkout", "-q", "-b", "dead");
    writeFileSync(join(origin, "VERSION"), "0.1.98.0\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-qm", "v0.1.98.0 feat: deleted later");
    git(origin, "checkout", "-q", "main");
    const clone = join(root, "clone");
    git(root, "clone", "-q", origin, clone);
    // Deleted on the REMOTE after the clone — the stale local ref survives.
    git(origin, "branch", "-qD", "dead");
    // A second remote carrying a stale claim branch: must never be counted.
    git(clone, "checkout", "-q", "-b", "tmp-upstream");
    writeFileSync(join(clone, "VERSION"), "0.1.99.0\n");
    git(clone, "add", "-A");
    git(clone, "commit", "-qm", "v0.1.99.0 upstream stale claim");
    const upSha = new TextDecoder().decode(git(clone, "rev-parse", "HEAD").stdout).trim();
    git(clone, "checkout", "-q", "main");
    git(clone, "branch", "-qD", "tmp-upstream");
    git(clone, "update-ref", "refs/remotes/upstream/stale", upSha);
    return { root, clone };
  }

  test("live path: only branches that exist on origin RIGHT NOW are claims", () => {
    const { root, clone } = liveFixture();
    const cwd = process.cwd();
    try {
      process.chdir(clone);
      const warnings: string[] = [];
      const claims = fetchGitClaimed("main", "VERSION", warnings);
      const versions = claims.map((c) => c.version);
      expect(versions).toContain("0.1.67.0"); // live sibling claim
      expect(versions).not.toContain("0.1.98.0"); // deleted on origin — stale local ref ignored
      expect(versions).not.toContain("0.1.99.0"); // second remote's refs are not our queue
      // The live path emits no staleness warning.
      expect(warnings.join(" ")).not.toContain("ls-remote");
    } finally {
      process.chdir(cwd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("zero local mutation: the stale remote-tracking ref survives the query", () => {
    // ls-remote reads the remote without fetch/prune — an allocator run must
    // never rewrite local refs as a side effect.
    const { root, clone } = liveFixture();
    const cwd = process.cwd();
    try {
      process.chdir(clone);
      fetchGitClaimed("main", "VERSION", []);
      const ref = git(clone, "rev-parse", "--verify", "-q", "refs/remotes/origin/dead");
      expect(ref.exitCode).toBe(0);
    } finally {
      process.chdir(cwd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fallback: ls-remote failure uses LOCAL refs/remotes/origin only, with a staleness warning", () => {
    // No origin remote configured at all — ls-remote must fail, and the
    // fallback must scan refs/remotes/origin ONLY (never other remotes).
    const dir = mkdtempSync(join(tmpdir(), "nextver-lsfallback-"));
    const cwd = process.cwd();
    try {
      git(dir, "init", "-q", "-b", "main");
      writeFileSync(join(dir, "VERSION"), "0.1.66.0\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "v0.1.66.0 chore: base");
      git(dir, "checkout", "-q", "-b", "sibling");
      writeFileSync(join(dir, "VERSION"), "0.1.67.0\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "v0.1.67.0 feat: sibling claimed this");
      const sibSha = new TextDecoder().decode(git(dir, "rev-parse", "HEAD").stdout).trim();
      git(dir, "checkout", "-q", "-b", "stale2");
      writeFileSync(join(dir, "VERSION"), "0.1.99.0\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "v0.1.99.0 upstream stale claim");
      const upSha = new TextDecoder().decode(git(dir, "rev-parse", "HEAD").stdout).trim();
      git(dir, "checkout", "-q", "main");
      git(dir, "update-ref", "refs/remotes/origin/sibling", sibSha);
      git(dir, "update-ref", "refs/remotes/upstream/stale", upSha);

      process.chdir(dir);
      const warnings: string[] = [];
      const claims = fetchGitClaimed("main", "VERSION", warnings);
      const versions = claims.map((c) => c.version);
      expect(versions).toContain("0.1.67.0"); // origin's local snapshot still counts
      expect(versions).not.toContain("0.1.99.0"); // upstream remote is ignored
      expect(warnings.join(" ")).toContain("stale local refs/remotes/origin");
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fetchGitClaimed — skips the currently checked-out branch", () => {
  const NEXTVER = join(import.meta.dir, "..", "bin", "gstack-next-version");

  function git(cwd: string, ...args: string[]) {
    return Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, timeout: 30_000 });
  }

  function fixtureWithOwnAndRival(
    ownBranch: string,
    ownVersion: string,
    rivalBranch?: string,
    rivalVersion?: string,
  ): { root: string; origin: string; clone: string } {
    const root = mkdtempSync(join(tmpdir(), "nextver-own-branch-"));
    const origin = join(root, "origin");
    mkdirSync(origin);
    git(origin, "init", "-q", "-b", "main");
    writeFileSync(join(origin, "VERSION"), "0.1.66.0\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-qm", "v0.1.66.0 chore: base");

    const branches: Array<[string, string]> = [[ownBranch, ownVersion]];
    if (rivalBranch && rivalVersion) branches.push([rivalBranch, rivalVersion]);
    for (const [branch, version] of branches) {
      git(origin, "checkout", "-q", "-b", branch, "main");
      writeFileSync(join(origin, "VERSION"), `${version}\n`);
      git(origin, "add", "-A");
      git(origin, "commit", "-qm", `v${version} feat: ${branch}`);
    }
    git(origin, "checkout", "-q", "main");

    const clone = join(root, "clone");
    git(root, "clone", "-q", origin, clone);
    git(clone, "checkout", "-q", ownBranch);
    return { root, origin, clone };
  }

  function readBranchClaims(dir: string): { branches: string[]; versions: string[]; warnings: string[] } {
    const prevCwd = process.cwd();
    const warnings: string[] = [];
    try {
      process.chdir(dir);
      type Claim = { branch: string; version: string };
      const claims = (fetchGitClaimed("main", "VERSION", warnings) as Claim[]).filter(
        (item: Claim) => !item.branch.startsWith("(shipped on"),
      );
      return {
        branches: claims.map((item: Claim) => item.branch),
        versions: claims.map((item: Claim) => item.version),
        warnings,
      };
    } finally {
      process.chdir(prevCwd);
    }
  }

  test("live ls-remote path skips the checked-out branch (including slash names) and keeps rival claims", () => {
    const { root, clone } = fixtureWithOwnAndRival("feat/mine", "0.1.67.0", "rival", "0.1.68.0");
    try {
      const { branches, versions } = readBranchClaims(clone);
      expect(branches).not.toContain("origin/feat/mine");
      expect(versions).not.toContain("0.1.67.0");
      expect(branches).toContain("origin/rival");
      expect(versions).toContain("0.1.68.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("local refs/remotes/origin fallback skips the checked-out branch and keeps rival claims", () => {
    const { root, clone } = fixtureWithOwnAndRival("feat/mine", "0.1.67.0", "rival", "0.1.68.0");
    try {
      git(clone, "remote", "set-url", "origin", join(root, "unreachable-origin"));
      const { branches, versions, warnings } = readBranchClaims(clone);
      expect(branches).not.toContain("origin/feat/mine");
      expect(versions).not.toContain("0.1.67.0");
      expect(branches).toContain("origin/rival");
      expect(versions).toContain("0.1.68.0");
      expect(warnings.join(" ")).toContain("stale local refs/remotes/origin");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("unrelated same-named local branch without tracking keeps the origin rival claim", () => {
    const { root, clone } = fixtureWithOwnAndRival("feat/mine", "0.1.67.0", "rival", "0.1.68.0");
    try {
      git(clone, "checkout", "-q", "main");
      git(clone, "branch", "-qD", "feat/mine");
      git(clone, "checkout", "-q", "--no-track", "-b", "feat/mine", "main");
      const { branches, versions } = readBranchClaims(clone);
      expect(branches).toContain("origin/feat/mine");
      expect(versions).toContain("0.1.67.0");
      expect(versions).toContain("0.1.68.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("branch tracking or pushing to a fork remote keeps same-named origin rival claims", () => {
    const { root, clone } = fixtureWithOwnAndRival("patch-1", "0.1.67.0", "rival", "0.1.68.0");
    try {
      // Upstream tracks fork instead of origin (both live ls-remote and local-refs fallback)
      git(clone, "remote", "add", "fork", join(root, "origin"));
      git(clone, "config", "branch.patch-1.remote", "fork");
      const live = readBranchClaims(clone);
      expect(live.branches).toContain("origin/patch-1");
      expect(live.versions).toContain("0.1.67.0");

      // Triangular fork workflow: tracks origin/main but pushes to fork
      git(clone, "config", "branch.patch-1.remote", "origin");
      git(clone, "config", "branch.patch-1.merge", "refs/heads/main");
      git(clone, "config", "branch.patch-1.pushRemote", "fork");
      const triangular = readBranchClaims(clone);
      expect(triangular.branches).toContain("origin/patch-1");
      expect(triangular.versions).toContain("0.1.67.0");

      // Local-refs fallback also keeps the origin rival when pushing to fork
      git(clone, "remote", "set-url", "origin", join(root, "unreachable-origin"));
      const fallback = readBranchClaims(clone);
      expect(fallback.branches).toContain("origin/patch-1");
      expect(fallback.versions).toContain("0.1.67.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("untracked branch pushed to origin without -u still skips its own ancestor claim, and tracked branch skips after amend", () => {
    const { root, clone } = fixtureWithOwnAndRival("feat/mine", "0.1.67.0", "rival", "0.1.68.0");
    try {
      // Case A: tracked branch amended locally (origin/feat/mine is no longer an ancestor of HEAD)
      writeFileSync(join(clone, "note.txt"), "amended\n");
      git(clone, "add", "note.txt");
      git(clone, "commit", "-qm", "v0.1.67.0 feat: amended", "--amend");
      const afterAmend = readBranchClaims(clone);
      expect(afterAmend.branches).not.toContain("origin/feat/mine");
      expect(afterAmend.versions).not.toContain("0.1.67.0");
      expect(afterAmend.versions).toContain("0.1.68.0");

      // Case B: untracked branch whose HEAD contains origin/feat/mine (e.g. pushed without -u)
      git(clone, "reset", "-q", "--hard", "refs/remotes/origin/feat/mine");
      git(clone, "branch", "--unset-upstream");
      writeFileSync(join(clone, "followup.txt"), "followup\n");
      git(clone, "add", "followup.txt");
      git(clone, "commit", "-qm", "chore: followup");
      const untrackedAncestor = readBranchClaims(clone);
      expect(untrackedAncestor.branches).not.toContain("origin/feat/mine");
      expect(untrackedAncestor.versions).not.toContain("0.1.67.0");
      expect(untrackedAncestor.versions).toContain("0.1.68.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("branch tracking a different non-base origin branch does not hide same-named origin ancestor claim", () => {
    const { root, clone } = fixtureWithOwnAndRival("topic", "0.1.67.0", "stacked", "0.1.68.0");
    try {
      // Local 'topic' is built on origin/topic's commit, but explicitly tracks origin/stacked.
      git(clone, "config", "branch.topic.remote", "origin");
      git(clone, "config", "branch.topic.merge", "refs/heads/stacked");
      const { branches, versions } = readBranchClaims(clone);
      expect(branches).toContain("origin/topic");
      expect(versions).toContain("0.1.67.0");
      expect(branches).toContain("origin/stacked");
      expect(versions).toContain("0.1.68.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("origin with a differing pushurl (fetch shared, push fork) keeps same-named origin claims", () => {
    const { root, clone } = fixtureWithOwnAndRival("patch-1", "0.1.67.0", "rival", "0.1.68.0");
    try {
      git(clone, "remote", "set-url", "--push", "origin", join(root, "fork.git"));
      const { branches, versions } = readBranchClaims(clone);
      expect(branches).toContain("origin/patch-1");
      expect(versions).toContain("0.1.67.0");
      expect(versions).toContain("0.1.68.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("detached HEAD does not exclude any origin branch", () => {
    const { root, clone } = fixtureWithOwnAndRival("feat/mine", "0.1.67.0", "rival", "0.1.68.0");
    try {
      git(clone, "checkout", "-q", "--detach", "feat/mine");
      const { branches, versions } = readBranchClaims(clone);
      expect(branches).toContain("origin/feat/mine");
      expect(branches).toContain("origin/rival");
      expect(versions).toContain("0.1.67.0");
      expect(versions).toContain("0.1.68.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("CLI rerun in git fallback keeps the branch's own bumped version and still bumps past a rival", () => {
    const stubDir = mkdtempSync(join(tmpdir(), "nextver-own-stub-"));
    writeFileSync(join(stubDir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    writeFileSync(join(stubDir, "glab"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const env = { ...process.env, PATH: `${stubDir}:${process.env.PATH}` };

    const solo = fixtureWithOwnAndRival("feat/already-bumped", "0.1.67.0");
    const contested = fixtureWithOwnAndRival("feat/already-bumped", "0.1.67.0", "rival", "0.1.67.0");
    try {
      const soloProc = Bun.spawnSync(
        ["bun", "run", NEXTVER, "--base", "main", "--bump", "patch", "--current-version", "0.1.66.0", "--workspace-root", "null"],
        { cwd: solo.clone, env, timeout: 30_000 },
      );
      expect(soloProc.exitCode).toBe(0);
      const soloOut = JSON.parse(new TextDecoder().decode(soloProc.stdout));
      expect(soloOut.fallback).toBe("git");
      expect(soloOut.version).toBe("0.1.67.0");
      expect(soloOut.reason).toBe("no collision; clean bump from base");
      expect(soloOut.claimed.map((item: { branch: string }) => item.branch)).not.toContain("origin/feat/already-bumped");

      const contestedProc = Bun.spawnSync(
        ["bun", "run", NEXTVER, "--base", "main", "--bump", "patch", "--current-version", "0.1.66.0", "--workspace-root", "null"],
        { cwd: contested.clone, env, timeout: 30_000 },
      );
      expect(contestedProc.exitCode).toBe(0);
      const contestedOut = JSON.parse(new TextDecoder().decode(contestedProc.stdout));
      expect(contestedOut.fallback).toBe("git");
      expect(contestedOut.version).toBe("0.1.68.0");
      expect(contestedOut.reason).toBe("bumped past claimed 0.1.67.0");
      expect(contestedOut.claimed.map((item: { branch: string }) => item.branch)).toContain("origin/rival");
      expect(contestedOut.claimed.map((item: { branch: string }) => item.branch)).not.toContain("origin/feat/already-bumped");
    } finally {
      rmSync(stubDir, { recursive: true, force: true });
      rmSync(solo.root, { recursive: true, force: true });
      rmSync(contested.root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("fetchGitClaimed — unfetched live claims (G2: ls-remote advertises SHAs without objects)", () => {
  // `git ls-remote` lists a branch's tip sha without transferring objects, so
  // a branch pushed AFTER the last local fetch has no local object and both
  // VERSION reads fail. The old `continue` silently dropped that LIVE claim —
  // the exact duplicate-allocation this fallback exists to prevent.
  function git(cwd: string, ...args: string[]) {
    return Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, timeout: 30_000 });
  }

  function cloneFixture(): { root: string; origin: string; clone: string } {
    const root = mkdtempSync(join(tmpdir(), "nextver-unfetched-"));
    const origin = join(root, "origin");
    mkdirSync(origin);
    git(origin, "init", "-q", "-b", "main");
    writeFileSync(join(origin, "VERSION"), "0.1.66.0\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-qm", "v0.1.66.0 chore: base");
    const clone = join(root, "clone");
    git(root, "clone", "-q", origin, clone);
    return { root, origin, clone };
  }

  test("a claim branch pushed after the last local fetch is read via a targeted fetch", () => {
    const { root, origin, clone } = cloneFixture();
    const cwd = process.cwd();
    try {
      // The claim lands on origin AFTER the clone — its objects are absent
      // locally, so `git show <sha>:VERSION` and the remote-tracking read
      // both fail until the targeted fetch runs.
      git(origin, "checkout", "-q", "-b", "late-claim");
      writeFileSync(join(origin, "VERSION"), "0.1.70.0\n");
      git(origin, "add", "-A");
      git(origin, "commit", "-qm", "v0.1.70.0 feat: late claim");
      git(origin, "checkout", "-q", "main");

      process.chdir(clone);
      const warnings: string[] = [];
      const claims = fetchGitClaimed("main", "VERSION", warnings);
      expect(claims.map((c) => c.version)).toContain("0.1.70.0");
      expect(warnings.join(" ")).not.toContain("UNKNOWN claim");
    } finally {
      process.chdir(cwd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("MANY unfetched claim branches resolve with ONE batched fetch, not a per-branch crawl", () => {
    // The per-branch fetch loop this replaces ground a shallow CI clone
    // against a busy remote for minutes (dozens of sequential network
    // fetches). The network budget must stay one round trip no matter how
    // many branches are missing — pinned by counting `git fetch` spawns
    // through a PATH shim.
    const { root, origin, clone } = cloneFixture();
    const cwd = process.cwd();
    const oldPath = process.env.PATH;
    const shimDir = mkdtempSync(join(tmpdir(), "nextver-gitshim-"));
    try {
      for (const v of ["0.1.70.0", "0.1.71.0", "0.1.72.0"]) {
        git(origin, "checkout", "-q", "-b", `late-${v.replace(/\./g, "-")}`);
        writeFileSync(join(origin, "VERSION"), `${v}\n`);
        git(origin, "add", "-A");
        git(origin, "commit", "-qm", `v${v} feat: late claim`);
        git(origin, "checkout", "-q", "main");
      }

      const realGit = Bun.which("git");
      const spawnLog = join(shimDir, "spawns.log");
      writeFileSync(
        join(shimDir, "git"),
        `#!/bin/sh\necho "$@" >> "${spawnLog}"\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
      );

      process.chdir(clone);
      process.env.PATH = `${shimDir}:${oldPath}`;
      const warnings: string[] = [];
      const claims = fetchGitClaimed("main", "VERSION", warnings);
      process.env.PATH = oldPath;

      const versions = claims.map((c) => c.version);
      expect(versions).toContain("0.1.70.0");
      expect(versions).toContain("0.1.71.0");
      expect(versions).toContain("0.1.72.0");
      expect(warnings.join(" ")).not.toContain("UNKNOWN claim");
      const fetches = readFileSync(spawnLog, "utf-8")
        .split("\n")
        .filter((l) => l.startsWith("fetch "));
      expect(fetches.length).toBe(1);
      expect(fetches[0]).toContain("--no-auto-maintenance");
      for (const v of ["0-1-70-0", "0-1-71-0", "0-1-72-0"]) {
        expect(fetches[0]).toContain(`refs/heads/late-${v}`);
      }
    } finally {
      process.env.PATH = oldPath;
      process.chdir(cwd);
      rmSync(root, { recursive: true, force: true });
      rmSync(shimDir, { recursive: true, force: true });
    }
  });

  test("one unservable ref does not poison the batch — live claims still resolve, the ghost warns", () => {
    // A dangling sha fails the WHOLE batched transfer, so the still-missing
    // refs get a bounded per-branch retry: the real claim must come through
    // and only the ghost surfaces as UNKNOWN.
    const { root, origin, clone } = cloneFixture();
    const cwd = process.cwd();
    try {
      git(origin, "checkout", "-q", "-b", "late-claim");
      writeFileSync(join(origin, "VERSION"), "0.1.70.0\n");
      git(origin, "add", "-A");
      git(origin, "commit", "-qm", "v0.1.70.0 feat: late claim");
      git(origin, "checkout", "-q", "main");
      writeFileSync(
        join(origin, ".git", "refs", "heads", "ghost"),
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n",
      );

      process.chdir(clone);
      const warnings: string[] = [];
      const claims = fetchGitClaimed("main", "VERSION", warnings);
      expect(claims.map((c) => c.version)).toContain("0.1.70.0");
      const joined = warnings.join(" ");
      expect(joined).toContain("origin/ghost");
      expect(joined).toContain("UNKNOWN claim");
      expect(joined).not.toContain("late-claim");
    } finally {
      process.chdir(cwd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a claim STILL unreadable after the fetch surfaces as an UNKNOWN-claim warning, never silence", () => {
    const { root, origin, clone } = cloneFixture();
    const cwd = process.cwd();
    try {
      // A ref origin advertises but cannot serve: dangling sha written
      // straight into refs/. ls-remote lists it; every local read fails, the
      // targeted fetch fails ("not our ref"), and the object never appears.
      writeFileSync(
        join(origin, ".git", "refs", "heads", "ghost"),
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n",
      );

      process.chdir(clone);
      const warnings: string[] = [];
      const claims = fetchGitClaimed("main", "VERSION", warnings);
      expect(claims.map((c) => c.branch)).not.toContain("origin/ghost");
      const joined = warnings.join(" ");
      expect(joined).toContain("origin/ghost");
      expect(joined).toContain("UNKNOWN claim");
    } finally {
      process.chdir(cwd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a live branch that simply carries no VERSION file is not a claim and not an UNKNOWN warning", () => {
    const { root, origin, clone } = cloneFixture();
    const cwd = process.cwd();
    try {
      // Branch exists BEFORE the clone (objects local), VERSION deleted on it:
      // the read fails because the PATH is absent, not the object. Old
      // semantics (skip quietly) must hold — no phantom UNKNOWN noise.
      git(origin, "checkout", "-q", "-b", "docs-only");
      git(origin, "rm", "-q", "VERSION");
      git(origin, "commit", "-qm", "docs: no version file");
      git(origin, "checkout", "-q", "main");
      git(clone, "fetch", "-q", "origin");

      process.chdir(clone);
      const warnings: string[] = [];
      const claims = fetchGitClaimed("main", "VERSION", warnings);
      expect(claims.map((c) => c.branch)).not.toContain("origin/docs-only");
      expect(warnings.join(" ")).not.toContain("docs-only");
    } finally {
      process.chdir(cwd);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("width pinned on failed base read (3-digit repos)", () => {
  // readBaseVersion used to return a literal "0.0.0.0" when origin/<base> was
  // unreadable — a 4-digit string, which flipped versionWidth() to 4 and
  // handed a 3-digit repo a 4-digit slot its tooling can't read back (#2501's
  // width class, resurfacing through the failure path). The zero base is now
  // shaped by the LOCAL version file's width.
  const SCRIPT = join(import.meta.dir, "..", "bin", "gstack-next-version");

  test("a 3-digit repo keeps 3-digit allocation when origin/<base> is unreadable", () => {
    const dir = mkdtempSync(join(tmpdir(), "nextver-width3-"));
    const stubDir = mkdtempSync(join(tmpdir(), "nextver-width3-stub-"));
    try {
      // gh/glab stubs fail → host unknown → git fallback; no origin remote →
      // the base read fails too, which is the path under test.
      writeFileSync(join(stubDir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      writeFileSync(join(stubDir, "glab"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: dir, timeout: 30_000 });
      writeFileSync(join(dir, "VERSION"), "0.99.2\n");
      Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"], { cwd: dir, timeout: 30_000 });
      Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: dir, timeout: 30_000 });

      const proc = Bun.spawnSync(
        ["bun", "run", SCRIPT, "--base", "main", "--bump", "patch", "--workspace-root", "null"],
        { cwd: dir, env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}` }, timeout: 30_000 },
      );
      const out = JSON.parse(new TextDecoder().decode(proc.stdout));
      // Zero base at the repo's OWN width — never "0.0.0.0" in a 3-digit repo.
      expect(out.base_version).toBe("0.0.0");
      expect(out.version).toBe("0.0.1"); // 3-digit allocation, not 0.0.1.0
      expect(out.warnings.join(" ")).not.toContain("0.0.0.0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(stubDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("integration (smoke)", () => {
  const SMOKE_SCRIPT = join(import.meta.dir, "..", "bin", "gstack-next-version");
  const FAKE_OWNER = "fixture-owner";
  const CLAIM = { pr: 41, branch: "fixture/claim", version: "1.6.4.0", url: "https://github.com/fixture-owner/repo/pull/41" };
  // A named fake `gh` first on PATH answers every call the CLI makes in this
  // checkout and logs each argv; anything else exits 2 so a fixture gap cannot
  // silently change the path. The live GitHub API is never called.
  function fakeGh(dir: string): { calls: () => string[][]; glabCalls: () => string } {
    const log = join(dir, "gh-calls.log");
    const glabLog = join(dir, "glab-calls.log");
    const prList = JSON.stringify([{ number: CLAIM.pr, headRefName: CLAIM.branch, baseRefName: "main", headRepositoryOwner: { login: FAKE_OWNER }, url: CLAIM.url, isDraft: false }]);
    const content = Buffer.from(`${CLAIM.version}\n`).toString("base64");
    writeFileSync(join(dir, "gh"), [
      "#!/bin/sh",
      `printf '%s\\037' "$@" >> '${log}'; printf '\\n' >> '${log}'`,
      'case "$*" in',
      '  "auth status") exit 0 ;;',
      '  "pr view --json number -q .number") exit 1 ;;',
      `  "pr list --state open --limit 1000 --json number,headRefName,headRefOid,baseRefName,headRepositoryOwner,url,isDraft") printf '%s\\n' '${prList}'; exit 0 ;;`,
      `  "repo view --json owner -q .owner.login") echo '${FAKE_OWNER}'; exit 0 ;;`,
      `  "api repos/{owner}/{repo}/contents/VERSION?ref=${encodeURIComponent(CLAIM.branch)} -q .content") echo '${content}'; exit 0 ;;`,
      "esac",
      `echo "FAKE_GH_UNHANDLED $*" >> '${log}'`,
      'echo "FAKE_GH_UNHANDLED $*" >&2',
      "exit 2",
      "",
    ].join("\n"), { mode: 0o755 });
    writeFileSync(join(dir, "glab"), `#!/bin/sh\necho "$*" >> '${glabLog}'\nexit 1\n`, { mode: 0o755 });
    return {
      calls: () => readFileSync(log, "utf8").trimEnd().split("\n").map((line) => line.split("\x1f").filter(Boolean)),
      glabCalls: () => { try { return readFileSync(glabLog, "utf8"); } catch { return ""; } },
    };
  }

  test("CLI runs against real repo and emits parseable JSON", async () => {
    const stubDir = mkdtempSync(join(tmpdir(), "nextver-smoke-gh-"));
    try {
      const gh = fakeGh(stubDir);
      const proc = Bun.spawnSync([
        "bun",
        "run",
        "./bin/gstack-next-version",
        "--base",
        "main",
        "--bump",
        "patch",
        "--current-version",
        "1.6.3.0",
        "--workspace-root",
        "null", // skip sibling scan in CI
      ], { timeout: 30_000, env: { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ""}` } });
      const stderr = new TextDecoder().decode(proc.stderr);
      expect(proc.exitCode, stderr).toBe(0);
      const out = new TextDecoder().decode(proc.stdout);
      const parsed = JSON.parse(out);
      expect(parsed).toHaveProperty("version");
      expect(parseVersion(parsed.version)).not.toBeNull();
      expect(parsed).toHaveProperty("bump", "patch");
      expect(parsed).toHaveProperty("host");
      expect(["github", "gitlab", "unknown"]).toContain(parsed.host);
      expect(parsed).toHaveProperty("claimed");
      expect(Array.isArray(parsed.claimed)).toBe(true);
      expect(parsed).toHaveProperty("siblings");
      expect(parsed.siblings).toEqual([]); // --workspace-root null disabled scanning
      expect(parsed).toHaveProperty("version_path", "VERSION"); // default when no config + no flag

      const remote = execFileSync("git", ["remote", "get-url", "origin"], { cwd: join(import.meta.dir, ".."), encoding: "utf8", timeout: 10_000 }).trim();
      expect(gh.calls()).toEqual([
        ...(remote.includes("github.com") ? [] : [["auth", "status"]]),
        ["pr", "view", "--json", "number", "-q", ".number"],
        ["pr", "list", "--state", "open", "--limit", "1000", "--json", "number,headRefName,headRefOid,baseRefName,headRepositoryOwner,url,isDraft"],
        ["repo", "view", "--json", "owner", "-q", ".owner.login"],
        ["api", `repos/{owner}/{repo}/contents/VERSION?ref=${encodeURIComponent(CLAIM.branch)}`, "-q", ".content"],
      ]);
      expect(gh.calls().flat().join(" ")).not.toContain("FAKE_GH_UNHANDLED");
      expect(stderr).not.toContain("FAKE_GH_UNHANDLED");
      expect(gh.glabCalls()).toBe("");
      expect(parsed.host).toBe("github");
      expect(parsed.offline).toBe(false);
      expect(parsed.fallback).toBeNull();
      expect(parsed.warnings).toEqual([]);
      expect(parsed.claimed).toEqual([CLAIM]); // the canned PR's owner matches the canned repo owner
      expect(parsed.complete).toBe(true);
      expect(parsed.unknown_claims).toEqual([]);
      expect(parsed.version).toBe("1.6.5.0"); // the canned claim on 1.6.4.0 is skipped
    } finally {
      rmSync(stubDir, { recursive: true, force: true });
    }
  }, 30_000); // Headroom over the 4-5s wall time of the spawned process under load

  test("CLI runs with --version-path and surfaces it in JSON output", async () => {
    // G1 (#2334): an explicit --version-path must now exist (a missing pinned
    // file stops instead of reading as 0.0.0.0), so the pinned path is created
    // in a scratch repo instead of pointing at nothing inside this checkout.
    const dir = mkdtempSync(join(tmpdir(), "nextver-vpath-"));
    const stubDir = mkdtempSync(join(tmpdir(), "nextver-vpath-stub-"));
    try {
      writeFileSync(join(stubDir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      writeFileSync(join(stubDir, "glab"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: dir, timeout: 30_000 });
      mkdirSync(join(dir, "Tinas Second Brain", "health-tracker"), { recursive: true });
      writeFileSync(join(dir, "Tinas Second Brain", "health-tracker", "VERSION"), "1.6.3.0\n");
      const proc = Bun.spawnSync([
        "bun",
        "run",
        SMOKE_SCRIPT,
        "--base",
        "main",
        "--bump",
        "patch",
        "--current-version",
        "1.6.3.0",
        "--workspace-root",
        "null",
        "--version-path",
        "Tinas Second Brain/health-tracker/VERSION",
      ], { cwd: dir, env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}` }, timeout: 30_000 });
      const out = new TextDecoder().decode(proc.stdout);
      const parsed = JSON.parse(out);
      expect(parsed).toHaveProperty("version_path", "Tinas Second Brain/health-tracker/VERSION");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(stubDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("fetchGitClaimed — laundered ls-remote (exit 0, empty output) is never trusted", () => {
  // Some sandbox git wrappers launder exit codes: `git ls-remote --heads origin`
  // exits 0 with EMPTY output even when no origin exists (observed on the
  // Conductor /conductor/bin/git shim). Without the originConfigured guard,
  // that empty "success" reads as a live queue with zero claims — the exact
  // duplicate-allocation bug the guard closes. On healthy hosts the guarded
  // and unguarded paths are indistinguishable (ls-remote genuinely fails), so
  // only a laundering shim can pin the guard against reverts.
  test("no origin + shim that lies: claims still come from local refs, with the staleness warning", () => {
    const dir = mkdtempSync(join(tmpdir(), "nextver-launder-"));
    const stubDir = join(dir, "stub-bin");
    mkdirSync(stubDir);
    const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
    writeFileSync(
      join(stubDir, "git"),
      `#!/bin/sh\nif [ "$1" = "ls-remote" ]; then exit 0; fi\nexec ${realGit} "$@"\n`,
    );
    chmodSync(join(stubDir, "git"), 0o755);

    const git = (cwd: string, ...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, timeout: 30_000 });

    const cwd = process.cwd();
    const oldPath = process.env.PATH;
    try {
      git(dir, "init", "-q", "-b", "main");
      writeFileSync(join(dir, "VERSION"), "0.1.66.0\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "v0.1.66.0 chore: base");
      git(dir, "checkout", "-q", "-b", "sibling");
      writeFileSync(join(dir, "VERSION"), "0.1.67.0\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "v0.1.67.0 feat: sibling claimed this");
      const sibSha = new TextDecoder().decode(git(dir, "rev-parse", "HEAD").stdout).trim();
      git(dir, "checkout", "-q", "main");
      git(dir, "update-ref", "refs/remotes/origin/sibling", sibSha);

      process.chdir(dir);
      process.env.PATH = `${stubDir}:${oldPath}`;
      const warnings: string[] = [];
      const claims = fetchGitClaimed("main", "VERSION", warnings);
      const versions = claims.map((c) => c.version);
      // The empty exit-0 probe must NOT be believed as "live queue is empty":
      expect(versions).toContain("0.1.67.0");
      expect(warnings.join(" ")).toContain("stale local refs/remotes/origin");
    } finally {
      process.env.PATH = oldPath;
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("origin CONFIGURED + shim that lies: a zero-head exit-0 probe is distrusted, not read as an empty queue", () => {
    // The normal Conductor worktree state: origin IS configured, but the
    // laundering shim makes a failed ls-remote exit 0 with empty stdout. A
    // configured origin that advertises zero heads is contradictory (every
    // reachable remote advertises at least its default branch), so the
    // allocator must fall back to local refs with the laundering warning.
    const dir = mkdtempSync(join(tmpdir(), "nextver-launder-cfg-"));
    const stubDir = join(dir, "stub-bin");
    mkdirSync(stubDir);
    const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
    writeFileSync(
      join(stubDir, "git"),
      `#!/bin/sh\nif [ "$1" = "ls-remote" ]; then exit 0; fi\nexec ${realGit} "$@"\n`,
    );
    chmodSync(join(stubDir, "git"), 0o755);

    const git = (cwd: string, ...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, timeout: 30_000 });

    const cwd = process.cwd();
    const oldPath = process.env.PATH;
    try {
      git(dir, "init", "-q", "-b", "main");
      writeFileSync(join(dir, "VERSION"), "0.1.66.0\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "v0.1.66.0 chore: base");
      git(dir, "checkout", "-q", "-b", "sibling");
      writeFileSync(join(dir, "VERSION"), "0.1.67.0\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "v0.1.67.0 feat: sibling claimed this");
      const sibSha = new TextDecoder().decode(git(dir, "rev-parse", "HEAD").stdout).trim();
      git(dir, "checkout", "-q", "main");
      git(dir, "update-ref", "refs/remotes/origin/sibling", sibSha);
      // Configured origin (unreachable path — the shim intercepts before git tries it).
      git(dir, "remote", "add", "origin", "/nonexistent/laundered-origin.git");

      process.chdir(dir);
      process.env.PATH = `${stubDir}:${oldPath}`;
      const warnings: string[] = [];
      const claims = fetchGitClaimed("main", "VERSION", warnings);
      const versions = claims.map((c) => c.version);
      expect(versions).toContain("0.1.67.0");
      expect(warnings.join(" ")).toContain("advertised zero heads");
    } finally {
      process.env.PATH = oldPath;
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// G1 (#2334, #2343): gstack-next-version reads the same no-version signal as
// gstack-version-bump. Before, a repo with no VERSION file got a version
// allocated from an assumed 0.0.0.0 base, and a broken pin did the same.
describe("no version source: one signal, never an invented slot (G1)", () => {
  const SCRIPT = join(import.meta.dir, "..", "bin", "gstack-next-version");

  function runIn(files: Record<string, string>, extra: string[] = []) {
    const dir = mkdtempSync(join(tmpdir(), "nextver-nover-"));
    const stubDir = mkdtempSync(join(tmpdir(), "nextver-nover-stub-"));
    try {
      writeFileSync(join(stubDir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      writeFileSync(join(stubDir, "glab"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: dir, timeout: 30_000 });
      for (const [rel, body] of Object.entries(files)) {
        mkdirSync(join(dir, rel, ".."), { recursive: true });
        writeFileSync(join(dir, rel), body);
      }
      const proc = Bun.spawnSync(
        ["bun", "run", SCRIPT, "--base", "main", "--bump", "patch", "--workspace-root", "null", ...extra],
        { cwd: dir, env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}` }, timeout: 30_000 },
      );
      return {
        code: proc.exitCode,
        stdout: new TextDecoder().decode(proc.stdout),
        stderr: new TextDecoder().decode(proc.stderr),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(stubDir, { recursive: true, force: true });
    }
  }

  test("a versionless app reports no_version and allocates nothing", () => {
    const r = runIn({ "package.json": JSON.stringify({ name: "app", version: "2.3.4" }) }, ["--current-version", "0.0.0.0"]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.no_version).toBe(true);
    expect(out.version).toBeNull();
    expect(out.version_source.outcome).toBe("absent");
    expect(out.notice).toContain("Shipped without a version change");
  }, 30_000);

  test("a release-please repo is ambiguous: no slot, reason named", () => {
    const r = runIn({ "release-please-config.json": "{}", "package.json": JSON.stringify({ name: "a", version: "1.0.0" }) });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.version).toBeNull();
    expect(out.version_source.outcome).toBe("ambiguous");
    expect(out.version_source.reason).toContain("release-please");
  }, 30_000);

  test("a broken pin stops with the path instead of assuming 0.0.0.0", () => {
    const r = runIn({ ".gstack/version-path": "apps/web/package.json\n" });
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("apps/web/package.json does not exist");
    expect(r.stderr).not.toContain("assuming");
  }, 30_000);
});

// W2-A3 (fix wave 3): VERSION fetches run through async workers bounded at
// GH_API_CONCURRENCY, each with a 15 s timeout; claims and warnings are sorted
// by PR number, and a timed-out or failed fetch is an unknown claim. A named
// fake `gh` first on PATH answers every call with a per-PR delay; the live
// GitHub API is never called.
describe("concurrent VERSION fetches (W2-A3)", () => {
  const OWNER = "fixture-owner";
  type FakePR = { pr: number; version?: string; delay: number; reply?: "404" | "502" | "malformed" };
  const prBranch = (pr: number) => `fixture/pr-${pr}`;
  const prUrl = (pr: number) => `https://github.com/${OWNER}/repo/pull/${pr}`;
  const claim = (pr: number, version: string) => ({ pr, branch: prBranch(pr), version, url: prUrl(pr) });

  function delayedGh(dir: string, prs: FakePR[]): string {
    const flight = join(dir, "flight.log");
    const list = JSON.stringify(prs.map((p) => ({ number: p.pr, headRefName: prBranch(p.pr), baseRefName: "main", headRepositoryOwner: { login: OWNER }, url: prUrl(p.pr), isDraft: false })));
    const reply = (p: FakePR) => {
      if (p.reply === "404") return `echo 'gh: Not Found (HTTP 404)' >&2; exit 1`;
      if (p.reply === "502") return `echo 'gh: Server Error (HTTP 502)' >&2; exit 1`;
      const body = p.reply === "malformed" ? "not-a-version\n" : `${p.version}\n`;
      return `echo '${Buffer.from(body).toString("base64")}'; exit 0`;
    };
    writeFileSync(join(dir, "gh"), [
      "#!/bin/sh",
      'case "$*" in',
      `  "pr list --state open --limit 1000 --json number,headRefName,headRefOid,baseRefName,headRepositoryOwner,url,isDraft") printf '%s\\n' '${list}'; exit 0 ;;`,
      `  "repo view --json owner -q .owner.login") echo '${OWNER}'; exit 0 ;;`,
      ...prs.map((p) => `  "api repos/{owner}/{repo}/contents/VERSION?ref=${encodeURIComponent(prBranch(p.pr))} -q .content") echo + >> '${flight}'; sleep ${p.delay}; echo - >> '${flight}'; ${reply(p)} ;;`),
      "esac",
      'echo "FAKE_GH_UNHANDLED $*" >&2',
      "exit 2",
      "",
    ].join("\n"), { mode: 0o755 });
    return flight;
  }

  async function fetchWith(prs: FakePR[], fetchTimeoutMs?: number) {
    const dir = mkdtempSync(join(tmpdir(), "nextver-concurrency-"));
    const flight = delayedGh(dir, prs);
    const savedPath = process.env.PATH;
    process.env.PATH = `${dir}:${savedPath ?? ""}`;
    const warnings: string[] = [];
    const started = performance.now();
    try {
      const result: { claimed: { pr: number }[]; offline: boolean; unknownClaims: number[] } = await fetchGithubClaimed("main", "VERSION", null, warnings, fetchTimeoutMs);
      let running = 0;
      let maxInFlight = 0;
      for (const event of readFileSync(flight, "utf8").trim().split("\n")) {
        running += event === "+" ? 1 : -1;
        maxInFlight = Math.max(maxInFlight, running);
      }
      return { ...result, warnings, ms: performance.now() - started, maxInFlight };
    } finally {
      process.env.PATH = savedPath;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("8 PRs at 0.5 s each finish in under 2 s with every claim, sorted by PR number", async () => {
    const r = await fetchWith([48, 41, 47, 42, 46, 43, 45, 44].map((pr) => ({ pr, version: `1.6.${pr}.0`, delay: 0.5 })));
    expect(r.ms).toBeLessThan(2000); // gstack-timing-ok: the plan's contract (8 x 0.5 s serial took 4,160 ms)
    expect(r.offline).toBe(false);
    expect(r.claimed).toEqual([41, 42, 43, 44, 45, 46, 47, 48].map((pr) => claim(pr, `1.6.${pr}.0`)));
    expect(r.warnings).toEqual([]);
    expect(r.unknownClaims).toEqual([]);
    expect(r.maxInFlight).toBeGreaterThan(1);
  }, 30_000);

  test("randomized delays give the same claims, warnings and unknown claims every run, within the concurrency bound", async () => {
    let seed = 7;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
    const base: Omit<FakePR, "delay">[] = Array.from({ length: 14 }, (_, i) => ({ pr: 60 + i, version: `2.0.${i}.0` }));
    base[2]!.reply = "404";
    base[5]!.reply = "malformed";
    base[9]!.reply = "502";
    const runs = [];
    for (let run = 0; run < 3; run++) runs.push(await fetchWith(base.map((p) => ({ ...p, delay: Number((random() * 0.3).toFixed(2)) }))));
    for (const r of runs) {
      expect(r.claimed).toEqual(runs[0]!.claimed);
      expect(r.warnings).toEqual(runs[0]!.warnings);
      expect(r.unknownClaims).toEqual([69]);
      expect(r.maxInFlight).toBeLessThanOrEqual(10);
    }
    expect(runs[0]!.claimed.map((c) => c.pr)).toEqual([60, 61, 63, 64, 66, 67, 68, 70, 71, 72, 73]);
    expect(runs[0]!.warnings).toEqual([
      "PR #62: could not fetch VERSION (fork, private, or wrong path — try --version-path or .gstack/version-path)",
      "PR #65: VERSION is malformed (not-a-version)",
      "PR #69: VERSION fetch failed (gh: Server Error (HTTP 502)); claim unknown, the slot may collide; rerun, then ask the coordinator",
    ]);
  }, 60_000);

  test("a timed-out fetch is killed, keeps its cause and counts as an unknown claim", async () => {
    expect(VERSION_FETCH_TIMEOUT_MS).toBe(15000);
    const r = await fetchWith([{ pr: 51, version: "1.7.1.0", delay: 0.1 }, { pr: 52, version: "1.7.2.0", delay: 10 }], 500);
    expect(r.ms).toBeLessThan(5000); // gstack-timing-ok: the killed fetch must not wait out its 10 s sleeper
    expect(r.claimed).toEqual([claim(51, "1.7.1.0")]);
    expect(r.unknownClaims).toEqual([52]);
    expect(r.warnings).toEqual(["PR #52: VERSION fetch timed out after 0.5 s; claim unknown, the slot may collide; rerun, then ask the coordinator"]);
  }, 30_000);

  function cliRepo(dir: string): string {
    // A local origin whose path contains github.com pins host:"github" by the URL sniff, so no auth probe or network call runs.
    const bare = join(dir, "github.com", "origin.git");
    const work = join(dir, "work");
    const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, timeout: 30_000 });
    mkdirSync(bare, { recursive: true });
    mkdirSync(work);
    git(bare, "init", "-q", "--bare", "-b", "main");
    git(work, "init", "-q", "-b", "main");
    writeFileSync(join(work, "VERSION"), "1.6.3.0\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "v1.6.3.0 chore: base");
    git(work, "remote", "add", "origin", bare);
    git(work, "push", "-q", "origin", "main");
    return work;
  }

  test("a timed-out worker beside successful ones makes the pick provisional: complete false, on stderr and in warnings", () => {
    const dir = mkdtempSync(join(tmpdir(), "nextver-provisional-cli-"));
    try {
      delayedGh(dir, [{ pr: 91, version: "1.6.4.0", delay: 0 }, { pr: 92, version: "1.6.9.0", delay: 25 }, { pr: 93, version: "1.6.5.0", delay: 0.2 }]);
      const proc = Bun.spawnSync(["bun", "run", join(import.meta.dir, "..", "bin", "gstack-next-version"), "--base", "main", "--bump", "patch",
        "--current-version", "1.6.3.0", "--workspace-root", "null", "--exclude-pr", "999"],
      { cwd: cliRepo(dir), timeout: 40_000, env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` } });
      const out = JSON.parse(proc.stdout.toString());
      expect(out.claimed.map((c: { pr: number }) => c.pr)).toEqual([91, 93]);
      expect(out.unknown_claims).toEqual([92]);
      expect(out.complete).toBe(false);
      expect(out.version).toBe("1.6.6.0");
      const provisional = "provisional pick: the VERSION claims of PR #92 are unknown, so 1.6.6.0 is not a verified slot and may collide; rerun, then ask the coordinator before stamping";
      expect(out.warnings).toEqual(["PR #92: VERSION fetch timed out after 15 s; claim unknown, the slot may collide; rerun, then ask the coordinator", provisional]);
      expect(proc.stderr.toString()).toContain(`gstack-next-version: ${provisional}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("the CLI JSON carries unknown_claims", () => {
    const dir = mkdtempSync(join(tmpdir(), "nextver-unknown-cli-"));
    try {
      delayedGh(dir, [{ pr: 81, version: "1.6.4.0", delay: 0 }, { pr: 82, delay: 0, reply: "502" }]);
      const work = cliRepo(dir);
      const proc = Bun.spawnSync(["bun", "run", join(import.meta.dir, "..", "bin", "gstack-next-version"), "--base", "main", "--bump", "patch",
        "--current-version", "1.6.3.0", "--workspace-root", "null", "--exclude-pr", "999"],
      { cwd: work, timeout: 30_000, env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` } });
      const out = JSON.parse(proc.stdout.toString());
      expect(out.host, proc.stderr.toString()).toBe("github");
      expect(out.unknown_claims).toEqual([82]);
      expect(out.complete).toBe(false);
      expect(out.claimed.map((c: { pr: number }) => c.pr)).toEqual([81]);
      expect(out.version).toBe("1.6.5.0");
      expect(out.warnings).toContain("PR #82: VERSION fetch failed (gh: Server Error (HTTP 502)); claim unknown, the slot may collide; rerun, then ask the coordinator");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("sibling scan finds git worktrees outside the workspace_root layout (#4196)", () => {
  const NEXTVER = join(import.meta.dir, "..", "bin", "gstack-next-version");

  // Value: protects=a linked worktree anywhere on disk (Claude Code's .claude/worktrees, plain git worktree add) counts
  //   as a sibling when /ship picks a version, and workspace_root null still turns the scan off; fails_when=only
  //   <workspace_root>/<repo>/<workspace>/ is read, so two worktrees can take the same version; why_new=every sibling
  //   case used the Conductor layout or disabled the scan; seam=none
  test("a linked worktree outside workspace_root is a sibling; null disables the scan", () => {
    const root = mkdtempSync(join(tmpdir(), "nextver-wt-"));
    const work = join(root, "work");
    mkdirSync(work);
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
    git(work, "init", "-q", "-b", "main");
    writeFileSync(join(work, "VERSION"), "1.0.0.0\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "base");
    const wt = join(root, "elsewhere", "wt1");
    git(work, "worktree", "add", "-q", "-b", "feat", wt);
    writeFileSync(join(wt, "VERSION"), "1.0.1.0\n");
    git(wt, "commit", "-qam", "bump");
    const stubDir = mkdtempSync(join(tmpdir(), "nextver-stubgh-"));
    writeFileSync(join(stubDir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const run = (workspaceRoot: string) => {
      const proc = Bun.spawnSync(
        ["bun", "run", NEXTVER, "--base", "main", "--bump", "patch", "--current-version", "1.0.0.0", "--workspace-root", workspaceRoot],
        { cwd: work, env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}` }, timeout: 30_000 },
      );
      return JSON.parse(new TextDecoder().decode(proc.stdout));
    };
    try {
      const found = run(join(root, "no-such-root"));
      expect(found.siblings.map((s: any) => [s.branch, s.version])).toEqual([["feat", "1.0.1.0"]]);
      expect(run("null").siblings).toEqual([]);
    } finally {
      rmSync(stubDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("--summary and --ship-summary redaction", () => {
  const NEXTVER = join(import.meta.dir, "..", "bin", "gstack-next-version");

  const isolatedEnv = (stubDir: string, homeDir: string): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (["GSTACK_HOME", "GSTACK_STATE_ROOT", "GSTACK_STATE_DIR", "CLAUDE_PLUGIN_DATA"].includes(k)) continue;
      env[k] = v;
    }
    env.HOME = homeDir;
    env.PATH = `${stubDir}:${process.env.PATH ?? ""}`;
    return env;
  };

  test("buildSummaryOutput returns version:null when incomplete and rejects malformed versions", () => {
    expect(
      buildSummaryOutput(
        {
          version: "1.6.5.0",
          claimed: [
            { pr: 81, branch: "feat/a", version: "1.6.4.0", url: "https://example.invalid/81" },
            { pr: 82, branch: "feat/b", version: "1.6.4.1" },
          ],
          offline: false,
          complete: true,
        },
        "1.6.4.0",
      ),
    ).toEqual({
      branch_version: "1.6.4.0",
      version: "1.6.5.0",
      claimed_count: 2,
      offline: false,
    });

    expect(
      buildSummaryOutput({ version: "1.6.5.0", claimed: [], offline: false, complete: false }, "1.6.4.0"),
    ).toEqual({
      branch_version: "1.6.4.0",
      version: null,
      claimed_count: 0,
      offline: false,
    });

    expect(
      buildSummaryOutput({ version: "not-a-version", claimed: [], offline: false, complete: true }, "CANARY_BAD_BRANCH_VALUE"),
    ).toEqual({
      branch_version: null,
      version: null,
      claimed_count: 0,
      offline: false,
    });

    expect(normalizeValidatedVersion("1.2.3")).toBe("1.2.3");
    expect(normalizeValidatedVersion("01.02.03.04")).toBe("1.2.3.4");
    expect(normalizeValidatedVersion("invalid")).toBeNull();
  });

  test("buildShipSummaryOutput and sanitizeShipWarning strip paths, branches, URLs, and raw malformed text", () => {
    expect(
      buildShipSummaryOutput({
        version: "1.6.6.0",
        offline: false,
        fallback: null,
        complete: false,
        unknown_claims: [83],
        claimed: [{ pr: 81, branch: "private/branch", version: "1.6.4.0", url: "https://github.com/org/repo/pull/81" }],
        active_siblings: [
          {
            path: "/Users/dev/private-worktree/wt",
            branch: "private/sibling",
            version: "1.6.5.0",
            last_commit_ts: 1700000000,
            has_open_pr: false,
            is_active: true,
          },
        ],
        warnings: [
          "PR #82: VERSION is malformed (CANARY_RAW_PR_TEXT)",
          "MR !14: VERSION malformed (CANARY_RAW_MR_TEXT)",
          "PR #83: VERSION fetch failed (CANARY_STDERR_BODY); claim unknown, the slot may collide; rerun, then ask the coordinator",
          "gh pr list failed: CANARY_GH_STDERR",
          "origin/private-branch: VERSION unreadable even after a targeted fetch — counted as an UNKNOWN claim. Run `git fetch origin private-branch` and re-run to verify.",
          "provisional pick: the VERSION claims of PR #83 are unknown, so 1.6.6.0 is not a verified slot and may collide; rerun, then ask the coordinator before stamping",
        ],
      }),
    ).toEqual({
      version: "1.6.6.0",
      offline: false,
      fallback: null,
      complete: false,
      unknown_claims: [83],
      claimed: [{ pr: 81, version: "1.6.4.0" }],
      active_siblings: [{ version: "1.6.5.0" }],
      warnings: [
        "PR #82: VERSION is malformed",
        "MR !14: VERSION malformed",
        "PR #83: VERSION fetch failed; claim unknown, the slot may collide; rerun, then ask the coordinator",
        "gh pr list failed",
        "remote branch: VERSION unreadable even after a targeted fetch — counted as an UNKNOWN claim",
        "provisional pick: the VERSION claims of PR #83 are unknown, so 1.6.6.0 is not a verified slot and may collide; rerun, then ask the coordinator before stamping",
      ],
    });
    expect(sanitizeShipWarning("PR #9: VERSION is malformed (line1\nline2)")).toBe("PR #9: VERSION is malformed");
  });

  test("--summary and --ship-summary redact sibling paths, branch names, and malformed PR text under isolated HOME/workspace-root", () => {
    const root = mkdtempSync(join(tmpdir(), "nextver-summary-"));
    const work = join(root, "work");
    const stubDir = join(root, "stub-bin");
    const homeDir = join(root, "home");
    const wsRoot = join(root, "ws-root");
    mkdirSync(work, { recursive: true });
    mkdirSync(stubDir, { recursive: true });
    mkdirSync(join(homeDir, ".gstack"), { recursive: true });
    mkdirSync(wsRoot, { recursive: true });
    // Even if HOME configures workspace_root: null, explicit --workspace-root takes precedence.
    writeFileSync(join(homeDir, ".gstack", "config.yaml"), "workspace_root: null\n");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      });
    try {
      git(work, "init", "-q", "-b", "main");
      git(work, "remote", "add", "origin", "https://github.com/example/demo.git");
      writeFileSync(join(work, "VERSION"), "1.6.3.0\n");
      git(work, "add", "-A");
      git(work, "commit", "-qm", "base");
      git(work, "update-ref", "refs/remotes/origin/main", "HEAD");
      writeFileSync(join(work, "VERSION"), "1.6.4.0\n");
      git(work, "commit", "-qam", "branch bump");

      const siblingDir = join(root, "private-sibling-path-8821", "wt-secret-branch");
      git(work, "worktree", "add", "-q", "-b", "private-sibling-branch-8821", siblingDir);
      writeFileSync(join(siblingDir, "VERSION"), "1.6.5.0\n");
      git(siblingDir, "commit", "-qam", "sibling bump");

      const validB64 = Buffer.from("1.6.4.0\n").toString("base64");
      const malformedB64 = Buffer.from("CANARY_MALFORMED_PR_VALUE_9182\n").toString("base64");
      const ghStub = join(stubDir, "gh");
      writeFileSync(
        ghStub,
        `#!/bin/sh
case "$1 $2" in
  "pr list")
    if [ "\${FAKE_FAIL_PR:-0}" = "1" ]; then
      printf '%s\n' '[{"number":81,"headRefName":"feat-valid","baseRefName":"main","headRepositoryOwner":{"login":"example"},"url":"https://github.com/example/demo/pull/81","isDraft":false},{"number":82,"headRefName":"feat-malformed","baseRefName":"main","headRepositoryOwner":{"login":"example"},"url":"https://github.com/example/demo/pull/82","isDraft":false},{"number":83,"headRefName":"feat-error","baseRefName":"main","headRepositoryOwner":{"login":"example"},"url":"https://github.com/example/demo/pull/83","isDraft":false}]'
    else
      printf '%s\n' '[{"number":81,"headRefName":"feat-valid","baseRefName":"main","headRepositoryOwner":{"login":"example"},"url":"https://github.com/example/demo/pull/81","isDraft":false},{"number":82,"headRefName":"feat-malformed","baseRefName":"main","headRepositoryOwner":{"login":"example"},"url":"https://github.com/example/demo/pull/82","isDraft":false}]'
    fi
    exit 0
    ;;
  "pr view")
    exit 1
    ;;
  "auth status")
    exit 0
    ;;
  "repo view")
    printf '%s\n' 'example'
    exit 0
    ;;
  "api repos/"*|"api "*)
    case "$*" in
      *ref=feat-valid*)
        printf '%s\n' "${validB64}"
        exit 0
        ;;
      *ref=feat-malformed*)
        printf '%s\n' "${malformedB64}"
        exit 0
        ;;
      *ref=feat-error*)
        printf '%s\n' 'CANARY_STDERR_LEAK_9182 (HTTP 502)' >&2
        exit 1
        ;;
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

      const env = isolatedEnv(stubDir, homeDir);
      const baseArgs = [
        "bun",
        "--no-env-file",
        "--config=/dev/null", "--tsconfig-override=/dev/null",
        "run",
        NEXTVER,
        "--base",
        "main",
        "--bump",
        "patch",
        "--current-version",
        "1.6.3.0",
        "--workspace-root",
        wsRoot,
        "--exclude-pr",
        "999",
      ];
      // Control: full output includes the sibling path/branch and malformed PR warning.
      const fullProc = Bun.spawnSync(baseArgs, { cwd: work, env, timeout: 30_000 });
      const fullStdout = new TextDecoder().decode(fullProc.stdout);
      expect(fullProc.exitCode).toBe(0);
      expect(fullStdout).toContain("private-sibling-path-8821");
      expect(fullStdout).toContain("private-sibling-branch-8821");
      expect(fullStdout).toContain("CANARY_MALFORMED_PR_VALUE_9182");

      // --summary (complete queue)
      const proc = Bun.spawnSync([...baseArgs, "--summary"], { cwd: work, env, timeout: 30_000 });
      const stdout = new TextDecoder().decode(proc.stdout);
      const stderr = new TextDecoder().decode(proc.stderr);
      expect(proc.exitCode, stderr).toBe(0);
      const parsed = JSON.parse(stdout);
      expect(Object.keys(parsed).sort()).toEqual(["branch_version", "claimed_count", "offline", "version"]);
      expect(parsed).toEqual({
        branch_version: "1.6.4.0",
        version: "1.6.6.0",
        claimed_count: 1,
        offline: false,
      });
      for (const secret of ["private-sibling-path-8821", "private-sibling-branch-8821", "CANARY_MALFORMED_PR_VALUE_9182", "feat-malformed"]) {
        expect(stdout).not.toContain(secret);
      }
      expect(stderr).not.toContain("CANARY_MALFORMED_PR_VALUE_9182");

      // --summary (incomplete queue -> version is null so /review skips instead of claiming Slot free)
      const incEnv = { ...env, FAKE_FAIL_PR: "1" };
      const incProc = Bun.spawnSync([...baseArgs, "--summary"], { cwd: work, env: incEnv, timeout: 30_000 });
      const incStdout = new TextDecoder().decode(incProc.stdout);
      expect(incProc.exitCode).toBe(0);
      expect(JSON.parse(incStdout)).toEqual({
        branch_version: "1.6.4.0",
        version: null,
        claimed_count: 1,
        offline: false,
      });
      expect(incStdout).not.toContain("CANARY_STDERR_LEAK_9182");

      // --ship-summary (incomplete queue -> preserves complete:false, unknown_claims, version-only siblings, sanitized warnings)
      const shipProc = Bun.spawnSync([...baseArgs, "--ship-summary"], { cwd: work, env: incEnv, timeout: 30_000 });
      const shipStdout = new TextDecoder().decode(shipProc.stdout);
      const shipStderr = new TextDecoder().decode(shipProc.stderr);
      expect(shipProc.exitCode, shipStderr).toBe(0);
      const shipParsed = JSON.parse(shipStdout);
      expect(Object.keys(shipParsed).sort()).toEqual([
        "active_siblings",
        "claimed",
        "complete",
        "fallback",
        "offline",
        "unknown_claims",
        "version",
        "warnings",
      ]);
      expect(shipParsed).toEqual({
        version: "1.6.6.0",
        offline: false,
        fallback: null,
        complete: false,
        unknown_claims: [83],
        claimed: [{ pr: 81, version: "1.6.4.0" }],
        active_siblings: [{ version: "1.6.5.0" }],
        warnings: [
          "PR #82: VERSION is malformed",
          "PR #83: VERSION fetch failed; claim unknown, the slot may collide; rerun, then ask the coordinator",
          "provisional pick: the VERSION claims of PR #83 are unknown, so 1.6.6.0 is not a verified slot and may collide; rerun, then ask the coordinator before stamping",
        ],
      });
      for (const leaked of [
        "private-sibling-path-8821",
        "private-sibling-branch-8821",
        "feat-valid",
        "feat-malformed",
        "feat-error",
        "CANARY_MALFORMED_PR_VALUE_9182",
        "CANARY_STDERR_LEAK_9182",
      ]) {
        expect(shipStdout).not.toContain(leaked);
        expect(shipStderr).not.toContain(leaked);
      }

      // Mutually exclusive flags fail closed with exit 2.
      const bothProc = Bun.spawnSync([...baseArgs, "--summary", "--ship-summary"], { cwd: work, env, timeout: 30_000 });
      expect(bothProc.exitCode).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("--summary without --current-version resolves base and branch from the same .gstack/version-path locally without git fetch", () => {
    const root = mkdtempSync(join(tmpdir(), "nextver-monorepo-summary-"));
    const work = join(root, "work");
    const stubDir = join(root, "stub-bin");
    const homeDir = join(root, "home");
    const wsRoot = join(root, "ws-root");
    mkdirSync(join(work, ".gstack"), { recursive: true });
    mkdirSync(join(work, "pkg"), { recursive: true });
    mkdirSync(stubDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(wsRoot, { recursive: true });
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      });
    try {
      git(work, "init", "-q", "-b", "main");
      // Unreachable remote ensures any unexpected git fetch would fail or stall.
      git(work, "remote", "add", "origin", "file:///nonexistent/remote-should-not-fetch");
      writeFileSync(join(work, "VERSION"), "1.0.0\n");
      writeFileSync(join(work, ".gstack", "version-path"), "pkg/package.json\n");
      writeFileSync(join(work, "pkg", "package.json"), JSON.stringify({ name: "pkg", version: "5.0.0" }) + "\n");
      git(work, "add", "-A");
      git(work, "commit", "-qm", "base");
      git(work, "update-ref", "refs/remotes/origin/main", "HEAD");

      writeFileSync(
        join(stubDir, "gh"),
        `#!/bin/sh
case "$1 $2" in
  "auth status") exit 0 ;;
  "pr list") printf '[]\n'; exit 0 ;;
  "repo view") printf 'example\n'; exit 0 ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o755 },
      );

      const env = isolatedEnv(stubDir, homeDir);
      const proc = Bun.spawnSync(
        [
          "bun",
          "--no-env-file",
          "--config=/dev/null", "--tsconfig-override=/dev/null",
          "run",
          NEXTVER,
          "--base",
          "main",
          "--bump",
          "patch",
          "--workspace-root",
          wsRoot,
          "--exclude-pr",
          "999",
          "--summary",
        ],
        { cwd: work, env, timeout: 30_000 },
      );
      const stdout = new TextDecoder().decode(proc.stdout);
      const stderr = new TextDecoder().decode(proc.stderr);
      expect(proc.exitCode, stderr).toBe(0);
      // Both base and branch resolved from pkg/package.json (5.0.0 -> next patch 5.0.1), NOT root VERSION (1.0.0).
      expect(JSON.parse(stdout)).toEqual({
        branch_version: "5.0.0",
        version: "5.0.1",
        claimed_count: 0,
        offline: false,
      });

      // Missing origin/<base> ref returns offline:true locally with no git fetch.
      git(work, "update-ref", "-d", "refs/remotes/origin/main");
      const missingProc = Bun.spawnSync(
        [
          "bun",
          "--no-env-file",
          "--config=/dev/null", "--tsconfig-override=/dev/null",
          "run",
          NEXTVER,
          "--base",
          "main",
          "--bump",
          "patch",
          "--workspace-root",
          wsRoot,
          "--summary",
        ],
        { cwd: work, env, timeout: 30_000 },
      );
      expect(missingProc.exitCode).toBe(0);
      expect(JSON.parse(new TextDecoder().decode(missingProc.stdout))).toEqual({
        branch_version: null,
        version: null,
        claimed_count: 0,
        offline: true,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("--summary returns null branch_version without leaking malformed HEAD:VERSION or no-version paths", () => {
    const root = mkdtempSync(join(tmpdir(), "nextver-summary-edge-"));
    const badHeadRepo = join(root, "bad-head");
    const noVerRepo = join(root, "no-ver");
    const stubDir = join(root, "stub-bin");
    const homeDir = join(root, "home");
    mkdirSync(badHeadRepo, { recursive: true });
    mkdirSync(noVerRepo, { recursive: true });
    mkdirSync(stubDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      });
    try {
      writeFileSync(join(stubDir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const env = isolatedEnv(stubDir, homeDir);

      git(badHeadRepo, "init", "-q", "-b", "main");
      writeFileSync(join(badHeadRepo, "VERSION"), "CANARY_BAD_HEAD_VALUE_7361\n");
      git(badHeadRepo, "add", "-A");
      git(badHeadRepo, "commit", "-qm", "bad head version");
      writeFileSync(join(badHeadRepo, "VERSION"), "1.2.3.0\n");

      const badProc = Bun.spawnSync(
        [
          "bun",
          "--no-env-file",
          "--config=/dev/null", "--tsconfig-override=/dev/null",
          "run",
          NEXTVER,
          "--base",
          "main",
          "--bump",
          "patch",
          "--current-version",
          "1.2.0.0",
          "--workspace-root",
          "null",
          "--summary",
        ],
        { cwd: badHeadRepo, env, timeout: 30_000 },
      );
      const badStdout = new TextDecoder().decode(badProc.stdout);
      const badStderr = new TextDecoder().decode(badProc.stderr);
      expect(badProc.exitCode, badStderr).toBe(0);
      expect(badStdout).not.toContain("CANARY_BAD_HEAD_VALUE_7361");
      expect(badStderr).not.toContain("CANARY_BAD_HEAD_VALUE_7361");
      expect(JSON.parse(badStdout)).toEqual({
        branch_version: null,
        version: "1.2.1.0",
        claimed_count: 0,
        offline: false,
      });

      git(noVerRepo, "init", "-q", "-b", "main");
      writeFileSync(join(noVerRepo, "README.md"), "hi\n");
      git(noVerRepo, "add", "-A");
      git(noVerRepo, "commit", "-qm", "init");
      const noVerProc = Bun.spawnSync(
        ["bun", "--no-env-file", "--config=/dev/null", "--tsconfig-override=/dev/null", "run", NEXTVER, "--base", "main", "--bump", "patch", "--summary"],
        { cwd: noVerRepo, env, timeout: 30_000 },
      );
      const noVerStdout = new TextDecoder().decode(noVerProc.stdout);
      expect(noVerProc.exitCode).toBe(0);
      expect(JSON.parse(noVerStdout)).toEqual({
        branch_version: null,
        version: null,
        claimed_count: 0,
        offline: true,
      });

      const noVerShipProc = Bun.spawnSync(
        ["bun", "--no-env-file", "--config=/dev/null", "--tsconfig-override=/dev/null", "run", NEXTVER, "--base", "main", "--bump", "patch", "--ship-summary"],
        { cwd: noVerRepo, env, timeout: 30_000 },
      );
      expect(noVerShipProc.exitCode).toBe(0);
      expect(JSON.parse(new TextDecoder().decode(noVerShipProc.stdout))).toEqual({
        version: null,
        offline: true,
        fallback: null,
        complete: true,
        unknown_claims: [],
        claimed: [],
        active_siblings: [],
        warnings: [],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("forks, stacks and published tags", () => {
  const OWNER = "quayside";
  type PR = { number: number; branch: string; version: string; base?: string; fork?: string };

  /** A pushed repo on 1.6.2.0 whose `gh` knows these PRs; `tags` exist only on origin. */
  function run(prs: PR[], opts: { bump: string; tags?: string[]; exclude?: number; forksFail?: boolean; unread?: number }) {
    const dir = mkdtempSync(join(tmpdir(), "nextver-queue-"));
    try {
      const bare = join(dir, "github.com", "origin.git");
      const work = join(dir, "work");
      const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, timeout: 30_000, stdio: "pipe" });
      mkdirSync(bare, { recursive: true });
      mkdirSync(work);
      git(bare, "init", "-q", "--bare", "-b", "main");
      git(work, "init", "-q", "-b", "main");
      writeFileSync(join(work, "VERSION"), "1.6.2.0\n");
      git(work, "add", "-A");
      git(work, "commit", "-qm", "base");
      git(work, "remote", "add", "origin", bare);
      git(work, "push", "-q", "origin", "main");
      for (const tag of opts.tags ?? []) git(bare, "tag", tag, "main");
      const list = prs.map((p) => ({ number: p.number, headRefName: p.branch, headRefOid: `sha${p.number}`, baseRefName: p.base ?? "main", headRepositoryOwner: { login: p.fork ?? OWNER }, url: `https://x/${p.number}`, isDraft: false }));
      const forks = prs.filter((p) => p.fork);
      const reply = JSON.stringify({ data: { repository: Object.fromEntries(forks.map((p) => [`p${p.number}`, { text: `${p.version}\n` }])) } });
      writeFileSync(join(dir, "gh"), [
        "#!/bin/sh",
        'case "$*" in',
        `  "pr list "*) echo '${JSON.stringify(list)}'; exit 0 ;;`,
        `  "repo view "*) echo ${OWNER}; exit 0 ;;`,
        `  "api graphql "*sha*:VERSION*) ${opts.forksFail ? "exit 1" : `printf '%s\\n' '${reply}'; exit 0`} ;;`,
        // Our own repository answers a fork's branch name with main's VERSION.
        ...prs.map((p) => `  "api "*"ref=${p.branch} "*) ${p.number === opts.unread ? "echo 'HTTP 502' >&2; exit 1" : `echo '${Buffer.from(p.fork ? "1.6.2.0\n" : `${p.version}\n`).toString("base64")}'; exit 0`} ;;`),
        "esac",
        "exit 2",
      ].join("\n"), { mode: 0o755 });
      const proc = Bun.spawnSync(["bun", "run", join(import.meta.dir, "..", "bin", "gstack-next-version"), "--base", "main", "--bump", opts.bump,
        "--current-version", "1.6.2.0", "--workspace-root", "null", "--exclude-pr", String(opts.exclude ?? 999)],
      { cwd: work, timeout: 30_000, env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` } });
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);
      const out = JSON.parse(proc.stdout.toString());
      const brief = (list: { pr: number; version: string }[]) => list.map((c) => `${c.pr} ${c.version}`);
      return { ...out, own: brief(out.claimed), forks: brief(out.fork_claims) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a fork PR's own version is listed and never picked, without letting it push the pick further", () => {
    const dutch = { number: 77, branch: "dutch", version: "1.7.0.0", fork: "piet" };
    const r = run([dutch], { bump: "minor" });
    expect(r.forks).toEqual(["77 1.7.0.0"]);
    expect(r.own).toEqual([]);
    expect(r.fork_claims[0].branch).toBe("piet:dutch");
    expect(r.version).toBe("1.8.0.0");
    expect(run([{ ...dutch, version: "99.0.0.0" }], { bump: "minor" }).version).toBe("1.7.0.0");
  }, 30_000);

  test("fork versions that cannot be read are named in a warning", () => {
    const r = run([{ number: 77, branch: "dutch", version: "1.7.0.0", fork: "piet" }], { bump: "minor", forksFail: true });
    expect(r.forks).toEqual([]);
    expect(r.warnings.join()).toContain("#77");
  }, 30_000);

  test("a PR stacked on another counts once it raises its own version, at any depth", () => {
    const r = run([
      { number: 71, branch: "anchor", version: "1.7.0.0" },
      { number: 78, branch: "fees", version: "1.7.1.0", base: "anchor" },
      { number: 79, branch: "receipts", version: "1.7.1.0", base: "fees" },
      { number: 80, branch: "invoices", version: "1.7.2.0", base: "receipts" },
      { number: 90, branch: "old", version: "3.0.0.0", base: "release/2" },
    ], { bump: "patch" });
    expect(r.own).toEqual(["71 1.7.0.0", "78 1.7.1.0", "80 1.7.2.0"]);
    expect(r.claimed.map((c: { stacked_on?: number }) => c.stacked_on)).toEqual([undefined, 71, 79]);
    expect(r.version).toBe("1.7.3.0");
  }, 30_000);

  test("a stacked PR does not contest the version of the PR it stands on while that one lands", () => {
    const stack = [{ number: 71, branch: "anchor", version: "1.7.0.0" }, { number: 78, branch: "fees", version: "1.7.0.0", base: "anchor" }];
    const r = run(stack, { bump: "patch", exclude: 71 });
    expect(r.own).toEqual([]);
    expect(r.complete).toBe(true);
    const unread = run(stack, { bump: "patch", exclude: 71, unread: 71 });
    expect(unread.own).toEqual([]);
    expect(unread.unknown_claims).toEqual([78]);
  }, 30_000);

  test("a version published as a tag is never picked, even when this checkout has not fetched the tag", () => {
    const r = run([], { bump: "patch", tags: ["v1.6.3.0", "1.6.4", "v2.0.0-rc1", "v9.0.0"] });
    expect(r.tags_read).toBe("origin");
    expect(r.version).toBe("1.6.5.0");
    expect(r.reason).toContain("tag");
    expect(run([], { bump: "minor", tags: ["v1.6.3.0"] }).version).toBe("1.7.0.0");
  }, 30_000);
});
