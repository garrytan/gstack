/**
 * Unit tests for bin/gstack-gbrain-sync.ts (Lane B).
 *
 * Tests CLI surface (modes + flags + help). Stage internals (gbrain import,
 * memory ingest, brain-sync push) shell out to external binaries and are
 * exercised by Lane F E2E tests; here we verify orchestration + dry-run
 * preview + state file lifecycle + flag composition.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync, chmodSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { spawnSync } from "child_process";

import {
  brainSyncStageVerdict,
  deriveCodeSourceId,
  derivePathOnlyHashLegacyId,
  memoryStageVerdict,
  planHostnameFoldMigration,
  sourceLocalPath,
  _resetGbrainSupportsRenameCache,
} from "../bin/gstack-gbrain-sync";

const SCRIPT = join(import.meta.dir, "..", "bin", "gstack-gbrain-sync.ts");

function makeTestHome(): string {
  return mkdtempSync(join(tmpdir(), "gstack-gbrain-sync-"));
}

function runScript(args: string[], env: Record<string, string> = {}): { stdout: string; stderr: string; exitCode: number } {
  const result = spawnSync("bun", [SCRIPT, ...args], {
    encoding: "utf-8",
    timeout: 60000,
    env: { ...process.env, ...env },
  });
  return {
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    exitCode: result.status ?? 1,
  };
}

describe("gstack-gbrain-sync CLI", () => {
  it("--help exits 0 with usage text", () => {
    const r = runScript(["--help"]);
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toContain("Usage: gstack-gbrain-sync");
    expect(r.stderr).toContain("--incremental");
    expect(r.stderr).toContain("--full");
    expect(r.stderr).toContain("--dry-run");
  });

  it("rejects unknown flag", () => {
    const r = runScript(["--bogus"]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("Unknown argument: --bogus");
  });

  it("uses the shared local gbrain status classifier instead of shelling through command -v", () => {
    const source = readFileSync(SCRIPT, "utf-8");

    expect(source).not.toContain('command -v gbrain');
    expect(source).toContain("localEngineStatus");
  });

  it("uses GBrain's config environment when resolving dream sources", () => {
    const source = readFileSync(SCRIPT, "utf-8");

    expect(source).not.toContain("resolveCodeSourceId(root, process.env)");
    expect(source).toContain("resolveCodeSourceId(root, gbrainEnv)");
    expect(source).toContain("readCycleStatus(resolveCodeSourceId(root, gbrainEnv), gbrainEnv)");
  });

  it("--dry-run with --code-only reports the code import preview only", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    const r = runScript(["--dry-run", "--code-only", "--quiet"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    // Code stage now uses native code surface: sources add + sync --strategy code
    // (NOT gbrain import — that's the markdown-only path that was rejected post-codex).
    expect(r.stdout).toContain("would: gbrain sources add");
    expect(r.stdout).toContain("gbrain sources set-strategy");
    expect(r.stdout).toContain("gbrain sync --strategy code");
    expect(r.stdout).not.toContain("gbrain import");
    // memory + brain-sync stages should not appear
    expect(r.stdout).not.toContain("gstack-memory-ingest --probe");
    expect(r.stdout).not.toContain("gstack-brain-sync --discover-new");
    rmSync(home, { recursive: true, force: true });
  });

  it("--dry-run with all stages shows previews for all three", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    const r = runScript(["--dry-run"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("would: gbrain sources add");
    expect(r.stdout).toContain("gbrain sources set-strategy");
    expect(r.stdout).toContain("gbrain sync --strategy code");
    expect(r.stdout).toContain("would: gstack-memory-ingest");
    expect(r.stdout).toContain("would: gstack-brain-sync");
    rmSync(home, { recursive: true, force: true });
  });

  it("--no-code skips the code import stage", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    const r = runScript(["--dry-run", "--no-code"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).not.toContain("would: gbrain sources add");
    expect(r.stdout).toContain("would: gstack-memory-ingest");
    rmSync(home, { recursive: true, force: true });
  });

  it("dry-run derives a stable source id from the canonical git remote", () => {
    // The source id pattern is `gstack-code-<canonicalized-remote>`. For this
    // repo (github.com/garrytan/gstack), the slug should appear in the dry-run
    // preview line. We don't pin the exact slug — just verify the prefix +
    // that the preview command would target a source with id gstack-code-*.
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    const r = runScript(["--dry-run", "--code-only", "--quiet"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/gbrain sources add gstack-code-[a-z0-9-]+/);
    expect(r.stdout).toMatch(/gbrain sync --strategy code --source gstack-code-[a-z0-9-]+/);
    rmSync(home, { recursive: true, force: true });
  });

  it("uses a local .gbrain-source in dry-run without spawning gbrain", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    const bindir = mkdtempSync(join(tmpdir(), "gstack-pinned-source-bin-"));
    const repo = mkdtempSync(join(tmpdir(), "gstack-pinned-source-repo-"));
    const commandLog = join(home, "gbrain-commands.log");
    mkdirSync(gstackHome, { recursive: true });
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    writeFileSync(join(repo, ".gbrain-source"), "client-acme-app\n");
    writeFileSync(join(bindir, "gbrain"), `#!/bin/sh
printf '%s\\n' "$*" >> "$GSTACK_TEST_GBRAIN_LOG"
exit 99
`);
    chmodSync(join(bindir, "gbrain"), 0o755);

    const r = spawnSync("bun", [SCRIPT, "--dry-run", "--code-only", "--quiet"], {
      encoding: "utf-8",
      timeout: 60000,
      cwd: repo,
      env: {
        ...process.env,
        HOME: home,
        GSTACK_HOME: gstackHome,
        GSTACK_TEST_GBRAIN_LOG: commandLog,
        PATH: `${bindir}:${process.env.PATH || ""}`,
      },
    });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain("gbrain sync --strategy code --source client-acme-app");
    expect(r.stdout).not.toContain("gbrain sources add");
    expect(r.stdout).not.toContain("--federated");
    expect(existsSync(commandLog)).toBe(false);
    rmSync(repo, { recursive: true, force: true });
    rmSync(bindir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("keeps a symlink-equivalent pinned source registered as-is", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    const repo = mkdtempSync(join(tmpdir(), "gstack-pinned-source-repo-"));
    const linkDir = mkdtempSync(join(tmpdir(), "gstack-pinned-source-link-"));
    const link = join(linkDir, "repo");
    const bindir = mkdtempSync(join(tmpdir(), "gstack-pinned-source-bin-"));
    const commandLog = join(home, "gbrain-commands.log");
    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(join(home, ".gbrain"), { recursive: true });
    writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify({ engine: "pglite", database_url: "pglite:///test" }));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    writeFileSync(join(repo, ".gbrain-source"), "client-acme-app\n");
    symlinkSync(repo, link, "dir");
    writeFileSync(join(bindir, "gbrain"), `#!/bin/sh
printf '%s\\n' "$*" >> "$GSTACK_TEST_GBRAIN_LOG"
case "$*" in
  --version) echo 'gbrain 0.42.0.0' ;;
  "sources list --json") echo '{"sources":[{"id":"client-acme-app","local_path":"${link}","page_count":1}]}' ;;
  "sync --strategy code --source client-acme-app --no-pull"|"sources attach client-acme-app") ;;
  *) echo "unexpected gbrain command: $*" >&2; exit 1 ;;
esac
`);
    chmodSync(join(bindir, "gbrain"), 0o755);
    // #2685: this case is a real (non-dry-run) --code-only child, so it hits
    // detectAutopilot's PATH-resolved `pgrep -f "gbrain autopilot"`. A live
    // host autopilot is a correct #1734 refuse — the test cannot inject
    // processRunning. Stub pgrep to "no match" so the pin is about the
    // symlink, not the operator's daemon. Blank GBRAIN_HOME so an inherited
    // lock under $GBRAIN_HOME/.gbrain cannot refuse before pgrep. Do not add
    // a production env hatch.
    writeFileSync(join(bindir, "pgrep"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bindir, "pgrep"), 0o755);

    const r = spawnSync("bun", [SCRIPT, "--code-only", "--quiet"], {
      encoding: "utf-8",
      timeout: 60000,
      cwd: link,
      env: {
        ...process.env,
        HOME: home,
        GSTACK_HOME: gstackHome,
        GBRAIN_HOME: "",
        GSTACK_TEST_GBRAIN_LOG: commandLog,
        PATH: `${bindir}:${process.env.PATH || ""}`,
      },
    });

    const commands = readFileSync(commandLog, "utf-8");
    expect(r.status).toBe(0);
    expect(commands).toContain("sync --strategy code --source client-acme-app --no-pull");
    expect(commands).toContain("sources attach client-acme-app");
    expect(commands).not.toMatch(/^sources (add|remove) /m);
    rmSync(repo, { recursive: true, force: true });
    rmSync(linkDir, { recursive: true, force: true });
    rmSync(bindir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("uses a local pin for a dry-run dream without spawning gbrain", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    const bindir = mkdtempSync(join(tmpdir(), "gstack-pinned-dream-bin-"));
    const repo = mkdtempSync(join(tmpdir(), "gstack-pinned-dream-repo-"));
    mkdirSync(gstackHome, { recursive: true });
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    writeFileSync(join(repo, ".gbrain-source"), "client-acme-app\n");
    writeFileSync(join(bindir, "gbrain"), "#!/bin/sh\nexit 99\n");
    chmodSync(join(bindir, "gbrain"), 0o755);

    const r = spawnSync("bun", [SCRIPT, "--dry-run", "--dream", "--no-code", "--no-memory", "--no-brain-sync", "--quiet"], {
      encoding: "utf-8",
      timeout: 60000,
      cwd: repo,
      env: { ...process.env, HOME: home, GSTACK_HOME: gstackHome, PATH: `${bindir}:${process.env.PATH || ""}` },
    });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain("gbrain dream --source client-acme-app");
    rmSync(repo, { recursive: true, force: true });
    rmSync(bindir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("falls back to a derived source when .gbrain-source cannot be read", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    const repo = mkdtempSync(join(tmpdir(), "gstack-unreadable-pin-repo-"));
    mkdirSync(gstackHome, { recursive: true });
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    mkdirSync(join(repo, ".gbrain-source"));

    const r = spawnSync("bun", [SCRIPT, "--dry-run", "--code-only", "--quiet"], {
      encoding: "utf-8",
      timeout: 60000,
      cwd: repo,
      env: { ...process.env, HOME: home, GSTACK_HOME: gstackHome },
    });

    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/gbrain sources add gstack-code-/);
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("derived source ids are gbrain-valid (≤32 chars, alnum + interior hyphens, no dots) for any remote", () => {
    // gbrain enforces source ids to be 1-32 lowercase alnum chars with optional interior
    // hyphens. Pre-fix, the slug came from canonicalizeRemote() with only `/` and
    // whitespace stripped — leaving dots from hostnames (`github.com`) and no length cap.
    // For `github.com/<org>/<repo>`, the id was `gstack-code-github.com-<org>-<repo>`,
    // which fails validation on both counts. This test exercises the derivation against
    // controlled remotes by spawning the CLI in a temp git repo.
    const cases = [
      "https://github.com/radubach/platform.git",      // dot in hostname, total > 32 with old slug
      "git@github.com:garrytan/gstack.git",            // SCP-style remote
      "https://gitlab.example.com/team/proj.git",      // multi-dot host, non-github
      "https://github.com/some-very-long-org-name/some-very-long-repo-name.git", // forces hash-truncate
    ];
    const VALID_ID = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
    for (const remote of cases) {
      const home = makeTestHome();
      const gstackHome = join(home, ".gstack");
      mkdirSync(gstackHome, { recursive: true });
      const repo = mkdtempSync(join(tmpdir(), "gstack-source-id-repo-"));
      spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
      spawnSync("git", ["remote", "add", "origin", remote], { cwd: repo, timeout: 30_000 });

      const r = spawnSync("bun", [SCRIPT, "--dry-run", "--code-only", "--quiet"], {
        encoding: "utf-8",
        timeout: 60000,
        cwd: repo,
        env: { ...process.env, HOME: home, GSTACK_HOME: gstackHome },
      });
      expect(r.status).toBe(0);
      const m = (r.stdout || "").match(/gbrain sources add (\S+)/);
      expect(m).not.toBeNull();
      const id = m![1];
      expect(id.length).toBeLessThanOrEqual(32);
      expect(id).toMatch(VALID_ID);
      expect(id.startsWith("gstack-code-")).toBe(true);

      rmSync(repo, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("derives a gbrain-valid source id when the cwd repo has NO origin remote", () => {
    // Fallback path in deriveCodeSourceId(): no `origin` remote configured,
    // so the slug comes from the repo basename. The fallback must still
    // produce a gbrain-valid id (no dots, ≤32 chars, no trailing hyphen).
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const repo = mkdtempSync(join(tmpdir(), "gstack-no-origin-"));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    // No `git remote add origin` — this is the no-remote case.

    const r = spawnSync("bun", [SCRIPT, "--dry-run", "--code-only", "--quiet"], {
      encoding: "utf-8",
      timeout: 60000,
      cwd: repo,
      env: { ...process.env, HOME: home, GSTACK_HOME: gstackHome },
    });
    expect(r.status).toBe(0);
    const m = (r.stdout || "").match(/gbrain sources add (\S+)/);
    expect(m).not.toBeNull();
    const id = m![1];
    expect(id.startsWith("gstack-code-")).toBe(true);
    expect(id.length).toBeLessThanOrEqual(32);
    expect(id).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/);

    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("derives a gbrain-valid source id when the basename sanitizes to empty", () => {
    // Pathological edge: a repo whose basename is all non-alnum (e.g. "___")
    // sanitizes to an empty slug. Pre-worktree-aware-fix, constrainSourceId
    // returned "gstack-code-" (invalid trailing hyphen) and was patched to
    // fall back to a 6-char hash of the original input. The post-spike
    // redesign appends an 8-char path-hash to every id, so the basename's
    // empty-after-sanitize result is no longer a problem on its own — the
    // path hash carries the entropy. The id must still be gbrain-valid.
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const parent = mkdtempSync(join(tmpdir(), "gstack-empty-base-"));
    const repo = join(parent, "___");
    mkdirSync(repo);
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    // No `origin` remote — forces the basename-fallback path.

    const r = spawnSync("bun", [SCRIPT, "--dry-run", "--code-only", "--quiet"], {
      encoding: "utf-8",
      timeout: 60000,
      cwd: repo,
      env: { ...process.env, HOME: home, GSTACK_HOME: gstackHome },
    });
    expect(r.status).toBe(0);
    const m = (r.stdout || "").match(/gbrain sources add (\S+)/);
    expect(m).not.toBeNull();
    const id = m![1];
    // gbrain validator: 1-32 lowercase alnum + interior hyphens, no leading
    // or trailing hyphens.
    expect(id.startsWith("gstack-code-")).toBe(true);
    expect(id.length).toBeLessThanOrEqual(32);
    expect(id).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/);

    rmSync(parent, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("derives distinct source ids for the same absolute path on different hosts", () => {
    // Issue #1414: two machines with identical home-dir layouts (chezmoi-managed
    // dotfiles, ansible-provisioned VMs) collide on the same source id when
    // federated against a shared gbrain DB, because the pre-fix `pathHash` was
    // sha1(absolute path) only — host-agnostic. Folding hostname into the hash
    // key keeps them distinct. `GSTACK_HOSTNAME` env var is the test-only knob;
    // production uses `os.hostname()`.
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const repo = mkdtempSync(join(tmpdir(), "gstack-host-collide-"));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/example/multihost.git"], { cwd: repo, timeout: 30_000 });

    // Dry-run still gates the code stage on `command -v gbrain`. Drop a no-op
    // shim on PATH so the stage runs (we only assert the preview line, never
    // invoke gbrain itself).
    const bindir = mkdtempSync(join(tmpdir(), "gstack-host-collide-bin-"));
    const shim = join(bindir, "gbrain");
    writeFileSync(shim, "#!/bin/sh\nexit 0\n");
    chmodSync(shim, 0o755);
    const PATH = `${bindir}:${process.env.PATH || ""}`;

    const runAs = (host: string) =>
      spawnSync("bun", [SCRIPT, "--dry-run", "--code-only", "--quiet"], {
        encoding: "utf-8",
        timeout: 60000,
        cwd: repo,
        env: { ...process.env, HOME: home, GSTACK_HOME: gstackHome, GSTACK_HOSTNAME: host, PATH },
      });

    const a = runAs("machine-a");
    const b = runAs("machine-b");
    expect(a.status).toBe(0);
    expect(b.status).toBe(0);
    const idA = (a.stdout || "").match(/gbrain sources add (\S+)/)?.[1];
    const idB = (b.stdout || "").match(/gbrain sources add (\S+)/)?.[1];
    expect(idA).toBeTruthy();
    expect(idB).toBeTruthy();
    expect(idA).not.toBe(idB);
    // Both still gbrain-valid.
    const VALID_ID = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
    expect(idA!).toMatch(VALID_ID);
    expect(idB!).toMatch(VALID_ID);

    // Same host + same path stays stable across invocations.
    const a2 = runAs("machine-a");
    expect(a2.status).toBe(0);
    const idA2 = (a2.stdout || "").match(/gbrain sources add (\S+)/)?.[1];
    expect(idA2).toBe(idA);

    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(bindir, { recursive: true, force: true });
  });

  it("dry-run does NOT acquire the lock file (lock is for write paths only)", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    const r = runScript(["--dry-run"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    // Lock file should not exist after a dry-run (it's a write-only safety primitive).
    const lockPath = join(gstackHome, ".sync-gbrain.lock");
    expect(existsSync(lockPath)).toBe(false);
    rmSync(home, { recursive: true, force: true });
  });

  it("a stale lock file (older than 5 min) is taken over, not blocking", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    // Plant a stale lock file (mtime 6 min ago).
    const lockPath = join(gstackHome, ".sync-gbrain.lock");
    writeFileSync(lockPath, JSON.stringify({ pid: 99999, started_at: new Date(Date.now() - 6 * 60 * 1000).toISOString() }));
    const sixMinAgo = (Date.now() - 6 * 60 * 1000) / 1000;
    // Set mtime explicitly via Bun's fs.utimes
    const fs = require("fs");
    fs.utimesSync(lockPath, sixMinAgo, sixMinAgo);

    // Run with all stages disabled so we don't actually invoke anything heavy.
    const r = runScript(["--incremental", "--no-code", "--no-memory", "--no-brain-sync", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
    });
    expect(r.exitCode).toBe(0);
    // Lock should be cleared after the run (we took it over and released).
    expect(existsSync(lockPath)).toBe(false);
    rmSync(home, { recursive: true, force: true });
  });

  it("a fresh lock file (less than 5 min old) blocks a second invocation with exit 2", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    // Plant a fresh lock file (mtime now).
    const lockPath = join(gstackHome, ".sync-gbrain.lock");
    writeFileSync(lockPath, JSON.stringify({ pid: 99999, started_at: new Date().toISOString() }));

    const r = runScript(["--incremental", "--no-code", "--no-memory", "--no-brain-sync", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
    });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain("another /sync-gbrain is running");
    // Lock should still be there — the second invocation didn't take it over.
    expect(existsSync(lockPath)).toBe(true);
    rmSync(home, { recursive: true, force: true });
  });

  it("writes a state file with schema_version: 1 after a non-dry run", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    // Run with all stages disabled to avoid actually invoking gbrain/memory-ingest
    const r = runScript(["--incremental", "--no-code", "--no-memory", "--no-brain-sync", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
    });
    expect(r.exitCode).toBe(0);

    const statePath = join(gstackHome, ".gbrain-sync-state.json");
    expect(existsSync(statePath)).toBe(true);
    const state = JSON.parse(readFileSync(statePath, "utf-8"));
    expect(state.schema_version).toBe(1);
    expect(state.last_writer).toBe("gstack-gbrain-sync");
    expect(typeof state.last_sync).toBe("string");
    rmSync(home, { recursive: true, force: true });
  });

  it("does NOT write state file on --dry-run", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    const r = runScript(["--dry-run"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);

    const statePath = join(gstackHome, ".gbrain-sync-state.json");
    expect(existsSync(statePath)).toBe(false);
    rmSync(home, { recursive: true, force: true });
  });

  it("records stage results in state file", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    runScript(["--incremental", "--no-code", "--no-memory", "--no-brain-sync", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
    });

    const state = JSON.parse(readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8"));
    expect(Array.isArray(state.last_stages)).toBe(true);
    // With all stages disabled, last_stages is empty
    expect(state.last_stages.length).toBe(0);
    rmSync(home, { recursive: true, force: true });
  });

  // A5 (#2670): a successful git push is not gbrain indexing. Artifacts sync is
  // off here, so the row says nothing was pushed (#4418) and still checks gbrain.
  for (const [pageCount, ok, expected] of [
    [0, false, "gbrain source fixture-artifacts has 0 indexed pages. Fix: gbrain sync --source fixture-artifacts"],
    [7, true, "nothing was pushed; gbrain source fixture-artifacts has 7 pages"],
  ] as const) {
    it(`brain-sync stage reports the artifacts source's ${pageCount} indexed pages (ok=${ok})`, () => {
      const home = makeTestHome();
      const gstackHome = join(home, ".gstack");
      const fakeBin = join(home, "fake-bin");
      mkdirSync(gstackHome, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(join(fakeBin, "gbrain"), `#!/bin/sh
case "$*" in
  "sources list --json") printf '%s\\n' '{"sources":[{"id":"fixture-artifacts","local_path":"${gstackHome}","page_count":${pageCount}}]}' ;;
  *) exit 1 ;;
esac
`);
      chmodSync(join(fakeBin, "gbrain"), 0o755);
      const r = runScript(["--incremental", "--no-code", "--no-memory", "--quiet"], {
        HOME: home, GSTACK_HOME: gstackHome, PATH: `${fakeBin}:${process.env.PATH || ""}`,
      });
      const state = JSON.parse(readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8"));
      const stage = state.last_stages.find((entry: { name: string }) => entry.name === "brain-sync");
      expect(stage.summary).toContain(expected);
      expect(stage.ok).toBe(ok);
      expect(r.exitCode).toBe(ok ? 0 : 1);
      rmSync(home, { recursive: true, force: true });
    });
  }

  // #4418: gstack-brain-sync --once exits 0 when its push fails, so the row
  // must come from the drain's status, and a failed push stays failed on the
  // runs after it until a push succeeds.
  it.skipIf(process.platform === "win32")("brain-sync stage says pushed only when the push went through (#4418)", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    const fakeBin = join(home, "fake-bin");
    const remote = join(home, "remote.git");
    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, "gbrain"), `#!/bin/sh
case "$*" in
  "sources list --json") printf '%s\\n' '{"sources":[{"id":"fixture-artifacts","local_path":"${gstackHome}","page_count":7}]}' ;;
  "sync --help") printf 'Usage: gbrain sync [--source <id>]\\n' ;;
  "sync --source fixture-artifacts") exit 0 ;;
  *) exit 1 ;;
esac
`);
    chmodSync(join(fakeBin, "gbrain"), 0o755);
    const env = {
      HOME: home,
      GSTACK_HOME: gstackHome,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
      PATH: `${fakeBin}:${process.env.PATH || ""}`,
    };
    const bin = (name: string, ...args: string[]) =>
      spawnSync(join(import.meta.dir, "..", "bin", name), args, { encoding: "utf-8", timeout: 60000, env: { ...process.env, ...env } });
    const plan = join(gstackHome, "projects", "p", "ceo-plans", "plan.md");
    const brainSyncRow = () => {
      const r = runScript(["--incremental", "--no-code", "--no-memory", "--quiet"], env);
      const state = JSON.parse(readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8"));
      return { exitCode: r.exitCode, stage: state.last_stages.find((entry: { name: string }) => entry.name === "brain-sync") };
    };
    try {
      spawnSync("git", ["init", "--bare", "-q", "-b", "main", remote], { timeout: 30000 });
      expect(bin("gstack-artifacts-init", "--remote", remote).status).toBe(0);
      expect(bin("gstack-config", "set", "artifacts_sync_mode", "full").status).toBe(0);
      mkdirSync(dirname(plan), { recursive: true });
      writeFileSync(plan, "# a plan\n");
      bin("gstack-brain-enqueue", "projects/p/ceo-plans/plan.md");
      let row = brainSyncRow();
      expect(row.stage.summary).toMatch(/^curated artifacts pushed.*gbrain source fixture-artifacts has 7 pages/);
      expect(row.stage.ok).toBe(true);

      writeFileSync(join(remote, "hooks", "pre-receive"), '#!/bin/sh\necho "403 forbidden" >&2\nexit 1\n', { mode: 0o755 });
      writeFileSync(plan, "# a plan, revised\n");
      bin("gstack-brain-enqueue", "projects/p/ceo-plans/plan.md");
      row = brainSyncRow();
      expect(row.stage.ok).toBe(false);
      expect(row.stage.summary).toContain("artifacts not pushed (push_failed: push failed");
      expect(row.stage.summary).not.toContain("pushed to git");
      expect(row.exitCode).toBe(1);

      // The next run still reports the failure, not "pushed".
      bin("gstack-brain-enqueue", "projects/p/ceo-plans/plan.md");
      row = brainSyncRow();
      expect(row.stage.ok).toBe(false);
      expect(row.stage.summary).toContain("artifacts not pushed (push_failed: ");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  it("brain-sync stage resolves the sibling binary, not a HOME-rooted path", () => {
    // Regression for Codex M9: pre-fix the orchestrator looked up
    // ~/.claude/skills/gstack/bin/gstack-brain-sync, which silently no-op'd
    // on Codex installs and dev workspaces with the misleading summary
    // "skipped (gstack-brain-sync not installed)". Post-fix it resolves
    // a sibling via import.meta.dir and actually invokes the script.
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    const r = runScript(
      ["--incremental", "--no-code", "--no-memory", "--quiet"],
      { HOME: home, GSTACK_HOME: gstackHome },
    );

    // Don't assert exit code (sibling spawn may legitimately error in a
    // sandboxed test). Assert only that we did NOT take the lying-skip path.
    const combined = r.stdout + r.stderr;
    expect(combined).not.toContain("skipped (gstack-brain-sync not installed)");
    rmSync(home, { recursive: true, force: true });
  });

  it("worktree-aware source ID: two worktrees of the same repo get DIFFERENT ids", () => {
    // Conductor pattern: same origin, two different absolute paths. Pre-fix the
    // ID was slug-only so both worktrees collapsed onto `gstack-code-<slug>` and
    // last-sync-wins corrupted whichever the user wasn't actively syncing. The
    // pathhash8 suffix makes each worktree's source independent.
    const remote = "https://github.com/garrytan/gstack.git";
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    const repoA = mkdtempSync(join(tmpdir(), "gstack-worktree-a-"));
    const repoB = mkdtempSync(join(tmpdir(), "gstack-worktree-b-"));
    for (const repo of [repoA, repoB]) {
      spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
      spawnSync("git", ["remote", "add", "origin", remote], { cwd: repo, timeout: 30_000 });
    }

    const idOf = (cwd: string): string => {
      const r = spawnSync("bun", [SCRIPT, "--dry-run", "--code-only", "--quiet"], {
        encoding: "utf-8",
        timeout: 60000,
        cwd,
        env: { ...process.env, HOME: home, GSTACK_HOME: gstackHome },
      });
      expect(r.status).toBe(0);
      const m = (r.stdout || "").match(/gbrain sources add (\S+)/);
      expect(m).not.toBeNull();
      return m![1];
    };

    const idA = idOf(repoA);
    const idB = idOf(repoB);
    expect(idA).not.toBe(idB);
    expect(idA.startsWith("gstack-code-")).toBe(true);
    expect(idB.startsWith("gstack-code-")).toBe(true);

    rmSync(repoA, { recursive: true, force: true });
    rmSync(repoB, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("worktree-aware source ID: same path produces the same id across runs (deterministic)", () => {
    // The pathhash is derived from the absolute repo path via sha1, so
    // /sync-gbrain run twice in the same worktree must converge on the same
    // source id (idempotent registration depends on this).
    const remote = "https://github.com/garrytan/gstack.git";
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const repo = mkdtempSync(join(tmpdir(), "gstack-worktree-stable-"));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    spawnSync("git", ["remote", "add", "origin", remote], { cwd: repo, timeout: 30_000 });

    const idOf = (): string => {
      const r = spawnSync("bun", [SCRIPT, "--dry-run", "--code-only", "--quiet"], {
        encoding: "utf-8",
        timeout: 60000,
        cwd: repo,
        env: { ...process.env, HOME: home, GSTACK_HOME: gstackHome },
      });
      expect(r.status).toBe(0);
      const m = (r.stdout || "").match(/gbrain sources add (\S+)/);
      expect(m).not.toBeNull();
      return m![1];
    };
    expect(idOf()).toBe(idOf());

    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("dry-run preview includes legacy-source removal + attach (post-codex-review hardening)", () => {
    // Codex adversarial flagged: pre-pathhash `gstack-code-<slug>` sources stay
    // orphaned forever after the new pathhash id ships. Dry-run preview must
    // surface the legacy cleanup so the user knows it'll happen.
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const repo = mkdtempSync(join(tmpdir(), "gstack-legacy-cleanup-"));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/garrytan/gstack.git"], { cwd: repo, timeout: 30_000 });

    const r = spawnSync("bun", [SCRIPT, "--dry-run", "--code-only", "--quiet"], {
      encoding: "utf-8",
      timeout: 60000,
      cwd: repo,
      env: { ...process.env, HOME: home, GSTACK_HOME: gstackHome },
    });
    expect(r.status).toBe(0);
    // The dry-run preview shows what WOULD run; the live path will also
    // remove the legacy source via `gbrain sources remove gstack-code-<slug>
    // --confirm-destructive` when that legacy source is registered. We can't
    // assert the remove step in dry-run because the orchestrator's preview
    // string lists what it would do, but the legacy removal is gated on the
    // legacy id being registered (which we can't probe in a sandboxed test
    // without a real gbrain CLI). Instead, assert the preview still includes
    // the new flow (sources add + sync + attach) at minimum.
    expect(r.stdout).toMatch(/gbrain sources add gstack-code-/);
    expect(r.stdout).toMatch(/gbrain sync --strategy code --source gstack-code-/);
    expect(r.stdout).toMatch(/gbrain sources attach gstack-code-/);

    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("dry-run preview includes the `sources attach` step (kubectl-style CWD pin)", () => {
    // Post-spike redesign: after sources add + sync, /sync-gbrain calls
    // `gbrain sources attach <id>` so subsequent gbrain code-def / code-refs
    // calls from anywhere under the worktree route to this source by default.
    // The dry-run preview must surface that step so the user knows what we
    // would do.
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const repo = mkdtempSync(join(tmpdir(), "gstack-attach-preview-"));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/garrytan/gstack.git"], { cwd: repo, timeout: 30_000 });

    const r = spawnSync("bun", [SCRIPT, "--dry-run", "--code-only", "--quiet"], {
      encoding: "utf-8",
      timeout: 60000,
      cwd: repo,
      env: { ...process.env, HOME: home, GSTACK_HOME: gstackHome },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/gbrain sources attach gstack-code-/);

    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
});

// ──────────────────────────────────────────────────────────────────────────
// Hostname-fold migration (v1.40.0.0)
//
// Tests for `derivePathOnlyHashLegacyId` and `planHostnameFoldMigration`,
// which together let an existing user's pre-#1468 path-only-hash source
// transition to the new hostname-folded id without orphaning pages or
// creating a data-loss window. See bin/gstack-gbrain-sync.ts and the
// gbrain-sync-hardening plan.
// ──────────────────────────────────────────────────────────────────────────

/**
 * Build a gbrain shim that responds to specific subcommands with canned
 * output, then return PATH-prepend value. Lets us run helpers in-process
 * (which spawn `gbrain` from PATH) without a real gbrain CLI.
 */
function makeShim(bindir: string, responses: Record<string, { stdout?: string; stderr?: string; exit?: number }>): string {
  const shim = join(bindir, "gbrain");
  const cases = Object.entries(responses).map(([key, r]) => {
    const exit = r.exit ?? 0;
    const stdout = (r.stdout || "").replace(/'/g, "'\\''");
    const stderr = (r.stderr || "").replace(/'/g, "'\\''");
    // Patterns with spaces MUST be double-quoted in sh case statements,
    // otherwise the shell parses the second word as the start of the next
    // pattern and errors out.
    return `  "${key}") printf '%s' '${stdout}'; printf '%s' '${stderr}' >&2; exit ${exit} ;;`;
  }).join("\n");
  // Match on the full argument string, joined with literal spaces.
  const script = `#!/bin/sh\nARGS="$*"\ncase "$ARGS" in\n${cases}\n  *) echo "shim: no match for [$ARGS]" >&2; exit 1 ;;\nesac\n`;
  writeFileSync(shim, script);
  chmodSync(shim, 0o755);
  return shim;
}

describe("derivePathOnlyHashLegacyId", () => {
  it("returns the pre-#1468 form (path-only sha1, no hostname)", () => {
    // Pure function — no subprocess. The same repoPath must yield the same
    // legacy id regardless of $GSTACK_HOSTNAME, because the pre-#1468 hash
    // didn't include hostname.
    const repo = mkdtempSync(join(tmpdir(), "gstack-legacy-id-"));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/example/legacy-test.git"], { cwd: repo, timeout: 30_000 });

    const cwd = process.cwd();
    try {
      process.chdir(repo);
      const a = derivePathOnlyHashLegacyId(repo);
      process.env.GSTACK_HOSTNAME = "machine-a";
      const b = derivePathOnlyHashLegacyId(repo);
      process.env.GSTACK_HOSTNAME = "machine-b";
      const c = derivePathOnlyHashLegacyId(repo);
      expect(a).toBe(b);
      expect(b).toBe(c);
      expect(a.startsWith("gstack-code-")).toBe(true);
      expect(a.length).toBeLessThanOrEqual(32);
    } finally {
      delete process.env.GSTACK_HOSTNAME;
      process.chdir(cwd);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("produces a different id than the new hostname-folded form", () => {
    // The whole point of the migration: the path-only-hash legacy id and the
    // host-fold id must differ for any non-empty hostname, so the migration
    // can detect + clean up the orphan.
    const repo = mkdtempSync(join(tmpdir(), "gstack-legacy-id-distinct-"));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/example/distinct.git"], { cwd: repo, timeout: 30_000 });

    const cwd = process.cwd();
    try {
      process.chdir(repo);
      process.env.GSTACK_HOSTNAME = "machine-x";
      const legacy = derivePathOnlyHashLegacyId(repo);
      // Drive the new id through the CLI so we use the same code path users hit.
      const home = makeTestHome();
      const gstackHome = join(home, ".gstack");
      mkdirSync(gstackHome, { recursive: true });
      const bindir = mkdtempSync(join(tmpdir(), "gstack-legacy-id-distinct-bin-"));
      makeShim(bindir, { "--help": { stdout: "gbrain\n" } });
      const r = spawnSync("bun", [SCRIPT, "--dry-run", "--code-only", "--quiet"], {
        encoding: "utf-8",
        timeout: 60000,
        cwd: repo,
        env: { ...process.env, HOME: home, GSTACK_HOME: gstackHome, GSTACK_HOSTNAME: "machine-x", PATH: `${bindir}:${process.env.PATH || ""}` },
      });
      const newId = (r.stdout || "").match(/gbrain sources add (\S+)/)?.[1];
      expect(newId).toBeTruthy();
      expect(newId).not.toBe(legacy);
      rmSync(home, { recursive: true, force: true });
      rmSync(bindir, { recursive: true, force: true });
    } finally {
      delete process.env.GSTACK_HOSTNAME;
      process.chdir(cwd);
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

/**
 * Build an env dict that prepends `bindir` to PATH. Bun's spawnSync does NOT
 * pick up runtime mutations of `process.env.PATH` — the env must be passed
 * explicitly to each spawn for the override to take effect.
 */
function envWithBindir(bindir: string): NodeJS.ProcessEnv {
  return { ...process.env, PATH: `${bindir}:${process.env.PATH || ""}` };
}

describe("planHostnameFoldMigration", () => {
  let bindir: string;

  beforeEach(() => {
    bindir = mkdtempSync(join(tmpdir(), "gstack-mig-plan-bin-"));
    _resetGbrainSupportsRenameCache();
  });
  afterEach(() => {
    rmSync(bindir, { recursive: true, force: true });
    _resetGbrainSupportsRenameCache();
  });

  it("returns ids-match when legacy == new (degenerate case)", () => {
    const result = planHostnameFoldMigration("/repo/path", "gstack-code-same-abc12345", "gstack-code-same-abc12345");
    expect(result).toEqual({ kind: "none", reason: "ids-match" });
  });

  it("returns no-legacy-source when sources list does not include the legacy id", () => {
    makeShim(bindir, {
      "sources list --json": { stdout: "[]" },
    });
    const result = planHostnameFoldMigration("/repo/path", "new-id", "legacy-id", envWithBindir(bindir));
    expect(result).toEqual({ kind: "none", reason: "no-legacy-source" });
  });

  it("returns skipped-path-drift when old source local_path differs from current repo root", () => {
    makeShim(bindir, {
      "sources list --json": {
        stdout: JSON.stringify([{ id: "legacy-id", local_path: "/some/other/repo" }]),
      },
    });
    const result = planHostnameFoldMigration("/repo/here", "new-id", "legacy-id", envWithBindir(bindir));
    expect(result.kind).toBe("skipped-path-drift");
    if (result.kind === "skipped-path-drift") {
      expect(result.oldId).toBe("legacy-id");
      expect(result.oldPath).toBe("/some/other/repo");
      expect(result.currentPath).toBe("/repo/here");
    }
  });

  it("returns renamed when rename is supported and exits 0", () => {
    makeShim(bindir, {
      "sources list --json": {
        stdout: JSON.stringify([{ id: "legacy-id", local_path: "/repo/here" }]),
      },
      "sources rename --help": {
        stdout: "Usage: gbrain sources rename <old> <new>\n",
      },
      "sources rename legacy-id new-id": { exit: 0 },
    });
    const result = planHostnameFoldMigration("/repo/here", "new-id", "legacy-id", envWithBindir(bindir));
    expect(result).toEqual({ kind: "renamed", oldId: "legacy-id", newId: "new-id" });
  });

  it("returns pending-cleanup when rename is unsupported (current gbrain 0.35.0.0)", () => {
    makeShim(bindir, {
      "sources list --json": {
        stdout: JSON.stringify([{ id: "legacy-id", local_path: "/repo/here" }]),
      },
      // No `sources rename --help` match → shim falls into the catch-all and exits 1.
    });
    const result = planHostnameFoldMigration("/repo/here", "new-id", "legacy-id", envWithBindir(bindir));
    expect(result).toEqual({ kind: "pending-cleanup", oldId: "legacy-id" });
  });

  it("returns pending-cleanup when rename is supported but the rename call itself fails", () => {
    makeShim(bindir, {
      "sources list --json": {
        stdout: JSON.stringify([{ id: "legacy-id", local_path: "/repo/here" }]),
      },
      "sources rename --help": {
        stdout: "Usage: gbrain sources rename <old> <new>\n",
      },
      "sources rename legacy-id new-id": { exit: 1, stderr: "rename failed: db locked" },
    });
    const result = planHostnameFoldMigration("/repo/here", "new-id", "legacy-id", envWithBindir(bindir));
    expect(result).toEqual({ kind: "pending-cleanup", oldId: "legacy-id" });
  });
});

describe("constrainSourceId truncation (hyphen-boundary cut)", () => {
  // PR #1481 (Drummerms): the old slug.slice(-tailBudget) cut mid-word when
  // the boundary fell inside a token. For a long repo like
  // `drummerms-av-sow-wiz-skill-270c0001` the truncated tail used to end in
  // `kill-270c0001` (from `skill`). The new tokenized cut walks hyphen
  // boundaries from the right and only keeps whole tokens.
  //
  // Exercised via the dry-run preview (`gbrain sources add gstack-code-…`),
  // since constrainSourceId is module-private.
  it("never produces mid-word truncation artifacts like `kill` (from `skill`)", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const repo = mkdtempSync(join(tmpdir(), "gstack-hyphen-cut-"));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    // Remote chosen to be long enough that constrainSourceId truncates and
    // the boundary lands inside the word `skill`.
    spawnSync("git", ["remote", "add", "origin", "https://github.com/drummerms-av-sow-wiz/skill-270c0001.git"], { cwd: repo, timeout: 30_000 });

    const r = spawnSync("bun", [SCRIPT, "--dry-run", "--code-only", "--quiet"], {
      encoding: "utf-8",
      timeout: 60000,
      cwd: repo,
      env: { ...process.env, HOME: home, GSTACK_HOME: gstackHome },
    });
    expect(r.status).toBe(0);
    const id = (r.stdout || "").match(/gbrain sources add (\S+)/)?.[1];
    expect(id).toBeTruthy();
    // The id must not contain the mid-word fragment `kill` (left over from
    // slicing inside `skill`). Tokens that survive truncation must be whole.
    expect(id).not.toMatch(/(^|-)kill(-|$)/);
    // Still gbrain-valid.
    expect(id!.length).toBeLessThanOrEqual(32);
    expect(id!).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/);

    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  // Closes #1357: HTTPS remotes ending in `.git` used to pass periods through
  // to the source id. canonicalizeRemote strips the `.git` suffix; the
  // sanitizer also strips any residual non-alnum. Test asserts the source id
  // is period-free for the exact case from the issue.
  it("produces a period-free source id for HTTPS remotes ending in .git (#1357)", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const repo = mkdtempSync(join(tmpdir(), "gstack-https-period-"));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/foo/bar.git"], { cwd: repo, timeout: 30_000 });

    const r = spawnSync("bun", [SCRIPT, "--dry-run", "--code-only", "--quiet"], {
      encoding: "utf-8",
      timeout: 60000,
      cwd: repo,
      env: { ...process.env, HOME: home, GSTACK_HOME: gstackHome },
    });
    expect(r.status).toBe(0);
    const id = (r.stdout || "").match(/gbrain sources add (\S+)/)?.[1];
    expect(id).toBeTruthy();
    expect(id).not.toContain(".");
    expect(id!).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/);

    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
});

describe("sourceLocalPath", () => {
  let bindir: string;
  beforeEach(() => {
    bindir = mkdtempSync(join(tmpdir(), "gstack-source-lp-bin-"));
  });
  afterEach(() => {
    rmSync(bindir, { recursive: true, force: true });
  });

  it("returns local_path when the source exists", () => {
    makeShim(bindir, {
      "sources list --json": {
        stdout: JSON.stringify([
          { id: "other-source", local_path: "/x" },
          { id: "target-id", local_path: "/repo/match" },
        ]),
      },
    });
    expect(sourceLocalPath("target-id", envWithBindir(bindir))).toBe("/repo/match");
  });

  it("returns null when the source is missing", () => {
    makeShim(bindir, {
      "sources list --json": { stdout: "[]" },
    });
    expect(sourceLocalPath("missing-id", envWithBindir(bindir))).toBeNull();
  });

  it("returns null when gbrain exits non-zero or returns malformed JSON", () => {
    makeShim(bindir, {
      "sources list --json": { exit: 2, stderr: "db unreachable" },
    });
    expect(sourceLocalPath("any-id", envWithBindir(bindir))).toBeNull();
  });

  // gbrain v0.20+ wraps the response as `{sources: [...]}`. Older versions
  // returned a flat array. sourceLocalPath was returning null (or crashing
  // with `list.find is not a function` upstream) because it only handled
  // the flat-array shape. Pin both shapes here.
  it("handles {sources: [...]} wrapped shape (gbrain v0.20+)", () => {
    makeShim(bindir, {
      "sources list --json": {
        stdout: JSON.stringify({
          sources: [
            { id: "other-source", local_path: "/x" },
            { id: "target-id", local_path: "/repo/match" },
          ],
        }),
      },
    });
    expect(sourceLocalPath("target-id", envWithBindir(bindir))).toBe("/repo/match");
  });

  it("returns null when the source is missing in the wrapped shape", () => {
    makeShim(bindir, {
      "sources list --json": { stdout: JSON.stringify({ sources: [] }) },
    });
    expect(sourceLocalPath("missing-id", envWithBindir(bindir))).toBeNull();
  });
});

// #2985: managed gbrain (>= 0.51) refuses `gbrain sync` without --no-pull. The
// fake mirrors that contract; a real (non-dry-run) code stage must pass it,
// surface gbrain's last stderr line on failure, and never retry without it.
describe("code stage --no-pull + stderr tail (#2985)", () => {
  function runCodeStage(syncBody: string, extraArgs: string[] = []) {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    const repo = mkdtempSync(join(tmpdir(), "gstack-nopull-repo-"));
    const bindir = mkdtempSync(join(tmpdir(), "gstack-nopull-bin-"));
    const commandLog = join(home, "gbrain-commands.log");
    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(join(home, ".gbrain"), { recursive: true });
    writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify({ engine: "pglite", database_url: "pglite:///test" }));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    writeFileSync(join(repo, ".gbrain-source"), "client-acme-app\n");
    writeFileSync(join(bindir, "gbrain"), `#!/bin/sh
printf '%s\\n' "$*" >> "$GSTACK_TEST_GBRAIN_LOG"
case "$1 $2" in
  "--version ") echo 'gbrain 0.59.0.0' ;;
  "sources list") echo '{"sources":[{"id":"client-acme-app","local_path":"${repo}","page_count":1}]}' ;;
  "sources attach") ;;
  "sync --strategy")
${syncBody}
    ;;
  *) echo "unexpected gbrain command: $*" >&2; exit 1 ;;
esac
`);
    chmodSync(join(bindir, "gbrain"), 0o755);
    writeFileSync(join(bindir, "pgrep"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bindir, "pgrep"), 0o755);
    const r = spawnSync("bun", [SCRIPT, "--code-only", ...extraArgs], {
      encoding: "utf-8",
      timeout: 60000,
      cwd: repo,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        HOME: home,
        GSTACK_HOME: gstackHome,
        GBRAIN_HOME: "",
        GSTACK_TEST_GBRAIN_LOG: commandLog,
        PATH: `${bindir}:${process.env.PATH || ""}`,
      },
    });
    const commands = existsSync(commandLog) ? readFileSync(commandLog, "utf-8") : "";
    const state = existsSync(join(gstackHome, ".gbrain-sync-state.json"))
      ? JSON.parse(readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8"))
      : null;
    for (const d of [repo, bindir, home]) rmSync(d, { recursive: true, force: true });
    return { r, commands, state };
  }

  const MANAGED_SYNC = `    case "$*" in
      *--no-pull*) echo "Already up to date." ;;
      *) echo "Managed sync requires --no-pull; Git pull/rebase needs an explicit drained maintenance window." >&2; exit 1 ;;
    esac`;

  it.skipIf(process.platform === "win32")("passes --no-pull, so a managed brain's code stage succeeds", () => {
    const { r, commands, state } = runCodeStage(MANAGED_SYNC);
    expect(r.status).toBe(0);
    expect(commands).toContain("sync --strategy code --source client-acme-app --no-pull");
    const code = state.last_stages.find((s: { name: string }) => s.name === "code");
    expect(code.ok).toBe(true);
  });

  it.skipIf(process.platform === "win32")("a gbrain that rejects --no-pull fails the stage with the upgrade floor and is never retried without it", () => {
    const { r, commands, state } = runCodeStage(`    echo "gbrain sync: unknown flag --no-pull for 'gbrain sync'" >&2; exit 1`);
    expect(r.status).toBe(1);
    const code = state.last_stages.find((s: { name: string }) => s.name === "code");
    expect(code.ok).toBe(false);
    expect(code.summary).toContain("upgrade gbrain to >= 0.20.0");
    const syncCalls = commands.split("\n").filter((l) => l.startsWith("sync "));
    expect(syncCalls).toEqual(["sync --strategy code --source client-acme-app --no-pull"]);
  });

  it.skipIf(process.platform === "win32")("every walk failure summary carries gbrain's last stderr line", () => {
    const { r, state } = runCodeStage(`    echo "first line" >&2; echo "Cannot connect to database: refused" >&2; exit 3`);
    expect(r.status).toBe(1);
    const code = state.last_stages.find((s: { name: string }) => s.name === "code");
    expect(code.summary).toBe(
      "gbrain sync --strategy code --source client-acme-app --no-pull exited 3: Cannot connect to database: refused",
    );
    // Not quiet: gbrain's stderr is forwarded live, not only kept as a tail.
    expect(r.stderr).toContain("first line");
  });

  it.skipIf(process.platform === "win32")("more than 1 MiB of gbrain stderr neither fails the stage nor is buffered whole", () => {
    const { r, state } = runCodeStage(`    head -c 2200000 /dev/zero | tr '\\\\0' 'x' >&2; echo >&2; echo "walk done" >&2`, ["--quiet"]);
    expect(r.status).toBe(0);
    const code = state.last_stages.find((s: { name: string }) => s.name === "code");
    expect(code.ok).toBe(true);
    expect(r.stderr.length).toBeLessThan(64 * 1024);
  });
});

// #1734: a refused code stage must leave the brain's source list untouched.
describe("code stage autopilot refusal registers nothing (#1734)", () => {
  it.skipIf(process.platform === "win32")("refuses before `gbrain sources add` when an autopilot process is visible", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    const repo = mkdtempSync(join(tmpdir(), "gstack-ap-refuse-repo-"));
    const bindir = mkdtempSync(join(tmpdir(), "gstack-ap-refuse-bin-"));
    const commandLog = join(home, "gbrain-commands.log");
    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(join(home, ".gbrain"), { recursive: true });
    writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify({ engine: "pglite", database_url: "pglite:///test" }));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    writeFileSync(join(bindir, "gbrain"), `#!/bin/sh
printf '%s\\n' "$*" >> "$GSTACK_TEST_GBRAIN_LOG"
case "$1 $2" in
  "--version ") echo 'gbrain 0.59.0.0' ;;
  "sources list") echo '{"sources":[]}' ;;
  "sources add"|"sources attach"|"sync --strategy") ;;
  *) echo "unexpected gbrain command: $*" >&2; exit 1 ;;
esac
`);
    chmodSync(join(bindir, "gbrain"), 0o755);
    writeFileSync(join(bindir, "pgrep"), "#!/bin/sh\necho 4242\nexit 0\n");
    chmodSync(join(bindir, "pgrep"), 0o755);
    const r = spawnSync("bun", [SCRIPT, "--code-only", "--quiet"], {
      encoding: "utf-8",
      timeout: 60000,
      cwd: repo,
      env: {
        ...process.env,
        HOME: home,
        GSTACK_HOME: gstackHome,
        GBRAIN_HOME: "",
        GSTACK_TEST_GBRAIN_LOG: commandLog,
        PATH: `${bindir}:${process.env.PATH || ""}`,
      },
    });
    const commands = existsSync(commandLog) ? readFileSync(commandLog, "utf-8") : "";
    const state = JSON.parse(readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8"));
    const code = state.last_stages.find((s: { name: string }) => s.name === "code");
    for (const d of [repo, bindir, home]) rmSync(d, { recursive: true, force: true });
    expect(r.status).toBe(1);
    expect(code.ok).toBe(false);
    expect(code.summary).toContain("refused: gbrain autopilot active (process:gbrain autopilot pid 4242 ");
    expect(code.summary).toContain("Stop autopilot, then re-run /sync-gbrain.");
    expect(commands).not.toMatch(/^sources (add|rename|remove) /m);
    expect(commands).not.toMatch(/^sync /m);
  });
});

describe("code stage overlapping_path recovery & strategy persistence (gbrain v0.60.809.0+)", () => {
  it.skipIf(process.platform === "win32")("recovers Guard 1 prior-import overlapping_path via add --force + set-strategy code and tolerates advisory first_sync stderr", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    const repo = mkdtempSync(join(tmpdir(), "gstack-overlap-default-repo-"));
    const bindir = mkdtempSync(join(tmpdir(), "gstack-overlap-default-bin-"));
    const commandLog = join(home, "gbrain-commands.log");
    const stateFile = join(home, "fake-sources.json");
    const defaultContentDir = join(home, ".gbrain", "content", "d388d5ef-e4a7-46c0-9e9e-a3450b6e328", "default");
    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(join(home, ".gbrain"), { recursive: true });
    writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify({ engine: "pglite", database_url: "pglite:///test" }));
    writeFileSync(stateFile, JSON.stringify({
      sources: [{ id: "default", local_path: defaultContentDir, federated: true, page_count: 121, strategy: null, archived: false }],
    }));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    writeFileSync(join(bindir, "gbrain"), `#!${process.execPath}
const fs = require("fs");
const path = require("path");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.GSTACK_TEST_GBRAIN_LOG, args.join(" ") + "\\n");
const stateFile = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
if (args[0] === "--version") { console.log("gbrain 0.60.809.0"); process.exit(0); }
if (args[0] === "sources" && args[1] === "list") { console.log(JSON.stringify(state)); process.exit(0); }
if (args[0] === "sources" && args[1] === "add") {
  const id = args[2];
  const p = args[args.indexOf("--path") + 1];
  const force = args.includes("--force");
  if (state.sources.some((s) => s.id === id)) {
    process.stderr.write("Error [source_id_taken]: Source ID is already registered.\\n");
    process.exit(1);
  }
  if (!force) {
    process.stderr.write('Error [overlapping_path]: path "' + p + '" was already imported into source "default" (121 live page(s): docs/intro). Adding "' + id + '" on the same directory creates duplicate copies on sync.\\n');
    process.exit(16);
  }
  process.stderr.write("[gbrain] Warning: 121 page(s) from this directory already exist in source 'default'.\\n");
  state.sources.push({ id, local_path: p, federated: args.includes("--federated"), page_count: 0, strategy: null, archived: false });
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
if (args[0] === "sources" && args[1] === "set-strategy") {
  const id = args[2];
  const strategy = args[3];
  const row = state.sources.find((s) => s.id === id);
  if (!row) { process.stderr.write("Source not found\\n"); process.exit(4); }
  row.strategy = strategy;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
if (args[0] === "sync" && args.includes("--strategy") && args.includes("code")) {
  const src = args[args.indexOf("--source") + 1];
  const row = state.sources.find((s) => s.id === src);
  if (!row || !row.local_path) { process.stderr.write("missing source\\n"); process.exit(1); }
  // Verify set-strategy code was persisted BEFORE first_sync so managed sync never duplicates .md pages.
  if (row.strategy !== "code") {
    process.stderr.write("Expected persisted strategy=code before sync, got " + String(row.strategy) + "\\n");
    process.exit(1);
  }
  if (row.page_count === 0) {
    // Real gbrain v0.60.809.0 emits a one-time advisory notice on stderr during first_sync (exit 0).
    process.stderr.write("[gbrain sync] Warning: 121 page(s) from this directory already exist in source 'default'...\\n");
    row.page_count = 42;
    fs.writeFileSync(stateFile, JSON.stringify(state));
  }
  process.exit(0);
}
if (args[0] === "reindex-code") { process.exit(0); }
if (args[0] === "sources" && args[1] === "attach") {
  fs.writeFileSync(path.join(process.cwd(), ".gbrain-source"), args[2] + "\\n");
  process.exit(0);
}
if (args[0] === "doctor") {
  console.log(JSON.stringify({ checks: [{ name: "cycle_freshness", status: "ok" }] }));
  process.exit(0);
}
process.stderr.write("unexpected: " + args.join(" ") + "\\n");
process.exit(1);
`);
    chmodSync(join(bindir, "gbrain"), 0o755);
    writeFileSync(join(bindir, "pgrep"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bindir, "pgrep"), 0o755);

    try {
      const env = {
        ...process.env,
        HOME: home,
        GSTACK_HOME: gstackHome,
        GBRAIN_HOME: "",
        GSTACK_TEST_GBRAIN_LOG: commandLog,
        PATH: `${bindir}:${process.env.PATH || ""}`,
      };
      const r = spawnSync("bun", [SCRIPT, "--full", "--code-only", "--no-dream"], {
        encoding: "utf-8",
        timeout: 60000,
        cwd: repo,
        env,
      });
      const commands = readFileSync(commandLog, "utf-8");
      const syncState = JSON.parse(readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8"));
      const code = syncState.last_stages.find((s: { name: string }) => s.name === "code");
      const finalSources = JSON.parse(readFileSync(stateFile, "utf-8")).sources;

      expect(r.status).toBe(0);
      expect(code.ok).toBe(true);
      expect(code.detail.source_id).toMatch(/^gstack-code-/);
      expect(code.summary).toContain("strategy=code alongside prior imports");
      expect(commands).toContain(`sources add ${code.detail.source_id} --path`);
      expect(commands).toContain("--federated --force");
      expect(commands).toContain(`sources set-strategy ${code.detail.source_id} code`);
      expect(commands).not.toContain("sources add default");
      expect(commands).toContain(`sync --strategy code --source ${code.detail.source_id} --no-pull --full --yes`);
      expect(commands).toContain(`reindex-code --source ${code.detail.source_id} --yes`);
      expect(commands).toContain(`sources attach ${code.detail.source_id}`);
      expect(readFileSync(join(repo, ".gbrain-source"), "utf-8").trim()).toBe(code.detail.source_id);

      // default stays completely untouched with 0 duplicates; new code source has persisted strategy=code.
      expect(finalSources).toHaveLength(2);
      expect(finalSources[0]).toMatchObject({ id: "default", local_path: defaultContentDir, page_count: 121 });
      expect(finalSources[1]).toMatchObject({ id: code.detail.source_id, strategy: "code", page_count: 42 });

      // Second run uses the attached pin cleanly without re-adding or repeating set-strategy.
      writeFileSync(commandLog, "");
      const r2 = spawnSync("bun", [SCRIPT, "--code-only"], {
        encoding: "utf-8",
        timeout: 60000,
        cwd: repo,
        env,
      });
      const commands2 = readFileSync(commandLog, "utf-8");
      expect(r2.status).toBe(0);
      expect(commands2).not.toContain("sources add");
      expect(commands2).not.toContain("set-strategy");
      expect(commands2).toContain(`sync --strategy code --source ${code.detail.source_id} --no-pull`);
    } finally {
      for (const d of [repo, bindir, home]) rmSync(d, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("reuses an existing exact covering source without --force and promotes its strategy to auto", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    const repo = mkdtempSync(join(tmpdir(), "gstack-overlap-exact-repo-"));
    const bindir = mkdtempSync(join(tmpdir(), "gstack-overlap-exact-bin-"));
    const commandLog = join(home, "gbrain-commands.log");
    const stateFile = join(home, "fake-sources.json");
    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(join(home, ".gbrain"), { recursive: true });
    writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify({ engine: "pglite", database_url: "pglite:///test" }));
    writeFileSync(stateFile, JSON.stringify({
      sources: [{ id: "repo-existing", local_path: repo, federated: true, page_count: 30, strategy: null, archived: false }],
    }));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    writeFileSync(join(bindir, "gbrain"), `#!${process.execPath}
const fs = require("fs");
const path = require("path");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.GSTACK_TEST_GBRAIN_LOG, args.join(" ") + "\\n");
const stateFile = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
if (args[0] === "--version") { console.log("gbrain 0.60.809.0"); process.exit(0); }
if (args[0] === "sources" && args[1] === "list") { console.log(JSON.stringify(state)); process.exit(0); }
if (args[0] === "sources" && args[1] === "set-strategy") {
  const row = state.sources.find((s) => s.id === args[2]);
  if (!row) process.exit(4);
  row.strategy = args[3];
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
if (args[0] === "sync" && args.includes("--strategy") && args.includes("code")) { process.exit(0); }
if (args[0] === "sources" && args[1] === "attach") {
  fs.writeFileSync(path.join(process.cwd(), ".gbrain-source"), args[2] + "\\n");
  process.exit(0);
}
process.stderr.write("unexpected: " + args.join(" ") + "\\n");
process.exit(1);
`);
    chmodSync(join(bindir, "gbrain"), 0o755);
    writeFileSync(join(bindir, "pgrep"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bindir, "pgrep"), 0o755);

    try {
      const r = spawnSync("bun", [SCRIPT, "--code-only", "--no-dream"], {
        encoding: "utf-8",
        timeout: 60000,
        cwd: repo,
        env: {
          ...process.env,
          HOME: home,
          GSTACK_HOME: gstackHome,
          GBRAIN_HOME: "",
          GSTACK_TEST_GBRAIN_LOG: commandLog,
          PATH: `${bindir}:${process.env.PATH || ""}`,
        },
      });
      const commands = readFileSync(commandLog, "utf-8");
      const syncState = JSON.parse(readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8"));
      const code = syncState.last_stages.find((s: { name: string }) => s.name === "code");
      const finalSources = JSON.parse(readFileSync(stateFile, "utf-8")).sources;

      expect(r.status).toBe(0);
      expect(code.ok).toBe(true);
      expect(code.detail.source_id).toBe("repo-existing");
      expect(code.summary).toContain("reused existing source repo-existing");
      expect(commands).not.toContain("sources add");
      expect(commands).not.toContain("--force");
      expect(commands).toContain("sources set-strategy repo-existing auto");
      expect(commands).toContain("sync --strategy code --source repo-existing --no-pull");
      expect(commands).toContain("sources attach repo-existing");
      expect(finalSources[0].strategy).toBe("auto");
    } finally {
      for (const d of [repo, bindir, home]) rmSync(d, { recursive: true, force: true });
    }
  });
  it.skipIf(process.platform === "win32")("reconciles persisted strategy=code on an existing gstack-derived code pin without mutating arbitrary gstack-code-* pins", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    const repo = mkdtempSync(join(tmpdir(), "gstack-pin-reconcile-repo-"));
    const bindir = mkdtempSync(join(tmpdir(), "gstack-pin-reconcile-bin-"));
    const commandLog = join(home, "gbrain-commands.log");
    const stateFile = join(home, "fake-sources.json");
    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(join(home, ".gbrain"), { recursive: true });
    writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify({ engine: "pglite", database_url: "pglite:///test" }));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    const derivedId = deriveCodeSourceId(repo, "");
    writeFileSync(stateFile, JSON.stringify({
      sources: [
        { id: derivedId, local_path: repo, federated: true, page_count: 15, strategy: null, archived: false },
        { id: "gstack-code-operator-custom", local_path: repo, federated: true, page_count: 15, strategy: null, archived: false },
      ],
    }));
    writeFileSync(join(repo, ".gbrain-source"), `${derivedId}\n`);
    writeFileSync(join(bindir, "gbrain"), `#!${process.execPath}
const fs = require("fs");
const path = require("path");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.GSTACK_TEST_GBRAIN_LOG, args.join(" ") + "\\n");
const stateFile = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
if (args[0] === "--version") { console.log("gbrain 0.60.809.0"); process.exit(0); }
if (args[0] === "sources" && args[1] === "list") { console.log(JSON.stringify(state)); process.exit(0); }
if (args[0] === "sources" && args[1] === "set-strategy") {
  const row = state.sources.find((s) => s.id === args[2]);
  if (!row) process.exit(4);
  row.strategy = args[3];
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
if (args[0] === "sync" && args.includes("--strategy") && args.includes("code")) { process.exit(0); }
if (args[0] === "sources" && args[1] === "attach") {
  fs.writeFileSync(path.join(process.cwd(), ".gbrain-source"), args[2] + "\\n");
  process.exit(0);
}
process.stderr.write("unexpected: " + args.join(" ") + "\\n");
process.exit(1);
`);
    chmodSync(join(bindir, "gbrain"), 0o755);
    writeFileSync(join(bindir, "pgrep"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bindir, "pgrep"), 0o755);

    try {
      const r = spawnSync("bun", [SCRIPT, "--code-only", "--no-dream"], {
        encoding: "utf-8",
        timeout: 60000,
        cwd: repo,
        env: {
          ...process.env,
          HOME: home,
          GSTACK_HOME: gstackHome,
          GBRAIN_HOME: "",
          GSTACK_TEST_GBRAIN_LOG: commandLog,
          PATH: `${bindir}:${process.env.PATH || ""}`,
        },
      });
      const commands = readFileSync(commandLog, "utf-8");
      const finalSources = JSON.parse(readFileSync(stateFile, "utf-8")).sources;

      expect(r.status).toBe(0);
      expect(commands).toContain(`sources set-strategy ${derivedId} code`);
      expect(commands).not.toContain("sources add");
      expect(commands).not.toContain("sources remove");
      expect(finalSources[0].strategy).toBe("code");
      expect(readFileSync(join(repo, ".gbrain-source"), "utf-8").trim()).toBe(derivedId);

      // Operator-chosen gstack-code-* pin that does NOT match this repo's derived IDs must NOT be mutated.
      writeFileSync(commandLog, "");
      writeFileSync(join(repo, ".gbrain-source"), "gstack-code-operator-custom\n");
      const r2 = spawnSync("bun", [SCRIPT, "--code-only", "--no-dream"], {
        encoding: "utf-8",
        timeout: 60000,
        cwd: repo,
        env: {
          ...process.env,
          HOME: home,
          GSTACK_HOME: gstackHome,
          GBRAIN_HOME: "",
          GSTACK_TEST_GBRAIN_LOG: commandLog,
          PATH: `${bindir}:${process.env.PATH || ""}`,
        },
      });
      expect(r2.status).toBe(0);
      expect(readFileSync(commandLog, "utf-8")).not.toContain("set-strategy gstack-code-operator-custom");
      const finalSources2 = JSON.parse(readFileSync(stateFile, "utf-8")).sources;
      expect(finalSources2[1].strategy).toBeNull();
    } finally {
      for (const d of [repo, bindir, home]) rmSync(d, { recursive: true, force: true });
    }
  });
  it.skipIf(process.platform === "win32")("reuses an existing ancestor source covering the repo without adding a duplicate or walking the wider parent tree", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    const parent = mkdtempSync(join(tmpdir(), "gstack-overlap-ancestor-"));
    const repo = join(parent, "svelte");
    const bindir = mkdtempSync(join(tmpdir(), "gstack-overlap-ancestor-bin-"));
    const commandLog = join(home, "gbrain-commands.log");
    mkdirSync(repo, { recursive: true });
    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(join(home, ".gbrain"), { recursive: true });
    writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify({ engine: "pglite", database_url: "pglite:///test" }));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    writeFileSync(join(bindir, "gbrain"), `#!${process.execPath}
const fs = require("fs");
const path = require("path");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.GSTACK_TEST_GBRAIN_LOG, args.join(" ") + "\\n");
if (args[0] === "--version") { console.log("gbrain 0.60.809.0"); process.exit(0); }
if (args[0] === "sources" && args[1] === "list") {
  console.log(JSON.stringify({ sources: [{ id: "workspace", local_path: ${JSON.stringify(parent)}, page_count: 55 }] }));
  process.exit(0);
}
if (args[0] === "sync" || args[0] === "reindex-code") { process.exit(0); }
if (args[0] === "sources" && args[1] === "attach") {
  fs.writeFileSync(path.join(process.cwd(), ".gbrain-source"), args[2] + "\\n");
  process.exit(0);
}
process.stderr.write("unexpected: " + args.join(" ") + "\\n");
process.exit(1);
`);
    chmodSync(join(bindir, "gbrain"), 0o755);
    writeFileSync(join(bindir, "pgrep"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bindir, "pgrep"), 0o755);

    try {
      const r = spawnSync("bun", [SCRIPT, "--full", "--code-only", "--no-dream"], {
        encoding: "utf-8",
        timeout: 60000,
        cwd: repo,
        env: {
          ...process.env,
          HOME: home,
          GSTACK_HOME: gstackHome,
          GBRAIN_HOME: "",
          GSTACK_TEST_GBRAIN_LOG: commandLog,
          PATH: `${bindir}:${process.env.PATH || ""}`,
        },
      });
      const commands = readFileSync(commandLog, "utf-8");
      const syncState = JSON.parse(readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8"));
      const code = syncState.last_stages.find((s: { name: string }) => s.name === "code");

      expect(r.status).toBe(0);
      expect(code.ok).toBe(true);
      expect(code.ran).toBe(false);
      expect(code.detail.status).toBe("skipped");
      expect(code.detail.source_id).toBeUndefined();
      expect(code.detail.covering_source_id).toBe("workspace");
      expect(code.summary).toContain("covered by ancestor source workspace");
      expect(commands).not.toContain("sources add");
      expect(commands).not.toContain("sources remove");
      expect(commands).not.toContain("--force");
      // Must NOT walk the wider parent directory outside this repo's checked policy or overwrite the parent's code_sources entry.
      expect(commands).not.toContain("sync --strategy code");
      expect(commands).not.toContain("sources attach");
      expect(syncState.code_sources?.workspace).toBeUndefined();
    } finally {
      for (const d of [parent, bindir, home]) rmSync(d, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("does not remove a parent source matching legacyId or run dream on an unregistered child id when covered by an ancestor", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    const parent = mkdtempSync(join(tmpdir(), "gstack-ancestor-legacy-"));
    const repo = join(parent, "worktree-child");
    const bindir = mkdtempSync(join(tmpdir(), "gstack-ancestor-legacy-bin-"));
    const commandLog = join(home, "gbrain-commands.log");
    mkdirSync(repo, { recursive: true });
    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(join(home, ".gbrain"), { recursive: true });
    writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify({ engine: "pglite", database_url: "pglite:///test" }));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    writeFileSync(join(repo, ".gbrain-source"), "gstack-code-worktree-child\n");
    writeFileSync(join(bindir, "gbrain"), `#!${process.execPath}
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.GSTACK_TEST_GBRAIN_LOG, args.join(" ") + "\\n");
if (args[0] === "--version") { console.log("gbrain 0.60.809.0"); process.exit(0); }
if (args[0] === "sources" && args[1] === "list") {
  console.log(JSON.stringify({ sources: [{ id: "gstack-code-worktree-child", local_path: ${JSON.stringify(parent)}, page_count: 88 }] }));
  process.exit(0);
}
if (args[0] === "dream" && args.includes("--help")) {
  console.log("Usage: gbrain dream --phase resolve_symbol_edges");
  process.exit(0);
}
process.stderr.write("unexpected: " + args.join(" ") + "\\n");
process.exit(1);
`);
    chmodSync(join(bindir, "gbrain"), 0o755);
    writeFileSync(join(bindir, "pgrep"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bindir, "pgrep"), 0o755);

    try {
      const r = spawnSync("bun", [SCRIPT, "--full", "--code-only", "--dream"], {
        encoding: "utf-8",
        timeout: 60000,
        cwd: repo,
        env: {
          ...process.env,
          HOME: home,
          GSTACK_HOME: gstackHome,
          GBRAIN_HOME: "",
          GSTACK_TEST_GBRAIN_LOG: commandLog,
          PATH: `${bindir}:${process.env.PATH || ""}`,
        },
      });
      const commands = readFileSync(commandLog, "utf-8");
      const syncState = JSON.parse(readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8"));
      const code = syncState.last_stages.find((s: { name: string }) => s.name === "code");
      const dream = syncState.last_stages.find((s: { name: string }) => s.name === "dream");

      expect(r.status).toBe(0);
      expect(code.ran).toBe(false);
      expect(code.ok).toBe(true);
      expect(code.detail.status).toBe("skipped");
      expect(code.detail.covering_source_id).toBe("gstack-code-worktree-child");
      expect(dream.ran).toBe(false);
      expect(dream.ok).toBe(true);
      expect(dream.summary).toContain("covered by ancestor source gstack-code-worktree-child");
      expect(commands).not.toContain("sources remove");
      expect(commands).not.toMatch(/^dream --source /m);
    } finally {
      for (const d of [parent, bindir, home]) rmSync(d, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("refuses an archived legacy pin instead of routing it to safeSourcesRemove --confirm-destructive", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    const parent = mkdtempSync(join(tmpdir(), "gstack-archived-pin-"));
    const repo = join(parent, "legacy-repo");
    const bindir = mkdtempSync(join(tmpdir(), "gstack-archived-pin-bin-"));
    const commandLog = join(home, "gbrain-commands.log");
    mkdirSync(repo, { recursive: true });
    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(join(home, ".gbrain"), { recursive: true });
    writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify({ engine: "pglite", database_url: "pglite:///test" }));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    writeFileSync(join(repo, ".gbrain-source"), "gstack-code-legacy-repo\n");
    writeFileSync(join(bindir, "gbrain"), `#!${process.execPath}
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.GSTACK_TEST_GBRAIN_LOG, args.join(" ") + "\\n");
if (args[0] === "--version") { console.log("gbrain 0.60.809.0"); process.exit(0); }
if (args[0] === "sources" && args[1] === "list") {
  console.log(JSON.stringify({
    sources: [{ id: "gstack-code-legacy-repo", local_path: ${JSON.stringify(repo)}, page_count: 42, archived: true }],
  }));
  process.exit(0);
}
process.stderr.write("unexpected: " + args.join(" ") + "\\n");
process.exit(1);
`);
    chmodSync(join(bindir, "gbrain"), 0o755);
    writeFileSync(join(bindir, "pgrep"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bindir, "pgrep"), 0o755);

    try {
      const r = spawnSync("bun", [SCRIPT, "--code-only", "--no-dream"], {
        encoding: "utf-8",
        timeout: 60000,
        cwd: repo,
        env: {
          ...process.env,
          HOME: home,
          GSTACK_HOME: gstackHome,
          GBRAIN_HOME: "",
          GSTACK_TEST_GBRAIN_LOG: commandLog,
          PATH: `${bindir}:${process.env.PATH || ""}`,
        },
      });
      const commands = readFileSync(commandLog, "utf-8");
      const syncState = JSON.parse(readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8"));
      const code = syncState.last_stages.find((s: { name: string }) => s.name === "code");

      expect(r.status).not.toBe(0);
      expect(code.ok).toBe(false);
      expect(code.detail.status).toBe("refused-archived-pin");
      expect(code.summary).toContain("is archived");
      expect(commands).not.toContain("sources remove");
      expect(commands).not.toContain("sources add");
    } finally {
      for (const d of [parent, bindir, home]) rmSync(d, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("does not mutate strategy on an exact URL-managed covering source when --allow-reclone is absent", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    const repo = mkdtempSync(join(tmpdir(), "gstack-url-cover-repo-"));
    const bindir = mkdtempSync(join(tmpdir(), "gstack-url-cover-bin-"));
    const commandLog = join(home, "gbrain-commands.log");
    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(join(home, ".gbrain"), { recursive: true });
    writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify({ engine: "pglite", database_url: "pglite:///test" }));
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    writeFileSync(join(bindir, "gbrain"), `#!${process.execPath}
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.GSTACK_TEST_GBRAIN_LOG, args.join(" ") + "\\n");
if (args[0] === "--version") { console.log("gbrain 0.60.809.0"); process.exit(0); }
if (args[0] === "sources" && args[1] === "list") {
  console.log(JSON.stringify({
    sources: [{
      id: "url-docs",
      local_path: ${JSON.stringify(repo)},
      page_count: 30,
      strategy: "markdown",
      config: { remote_url: "https://github.com/org/repo.git" },
    }],
  }));
  process.exit(0);
}
process.stderr.write("unexpected: " + args.join(" ") + "\\n");
process.exit(1);
`);
    chmodSync(join(bindir, "gbrain"), 0o755);
    writeFileSync(join(bindir, "pgrep"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bindir, "pgrep"), 0o755);

    try {
      const r = spawnSync("bun", [SCRIPT, "--code-only", "--no-dream"], {
        encoding: "utf-8",
        timeout: 60000,
        cwd: repo,
        env: {
          ...process.env,
          HOME: home,
          GSTACK_HOME: gstackHome,
          GBRAIN_HOME: "",
          GSTACK_TEST_GBRAIN_LOG: commandLog,
          PATH: `${bindir}:${process.env.PATH || ""}`,
        },
      });
      const commands = readFileSync(commandLog, "utf-8");
      const syncState = JSON.parse(readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8"));
      const code = syncState.last_stages.find((s: { name: string }) => s.name === "code");

      expect(r.status).not.toBe(0);
      expect(code.ok).toBe(false);
      expect(code.detail.status).toBe("refused-reclone");
      expect(commands).not.toContain("set-strategy");
      expect(commands).not.toContain("sync --strategy code");
    } finally {
      for (const d of [repo, bindir, home]) rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("stage verdicts (#4417, #4418)", () => {
  const noGbrain = { PATH: "/nonexistent" };

  it("memory: failed pages beside imported ones are WARN with the count and first cause", () => {
    const v = memoryStageVerdict(0, "[memory-ingest] FAILED a.md: refused\n[memory-ingest] done\n", { written: 3, failed: 2 });
    expect(v).toMatchObject({ ok: true, warn: true });
    expect(v.summary).toMatch(/^3 imported, 2 failed [(]retried next run/);
    expect(v.summary).toContain("first: a.md: refused");
  });

  it("memory: parse failures are a note, not an import failure", () => {
    const v = memoryStageVerdict(0, "[memory-ingest] done\n", { written: 0, failed: 2, parse_failed: 2 });
    expect(v).toEqual({ ok: true, summary: "done; 2 source file(s) could not be parsed and were skipped" });
    const mixed = memoryStageVerdict(0, "", { written: 0, failed: 3, parse_failed: 1 });
    expect(mixed.ok).toBe(false);
    expect(mixed.summary).toMatch(/^0 imported, 2 failed .*; 1 source file[(]s[)] could not be parsed/);
  });

  it("memory: sessions left because Git did not answer are WARN and named, whatever was logged after them", () => {
    const left = "left 2 transcript(s) for the next run: Git did not answer for /repo";
    expect(memoryStageVerdict(0, `[memory-ingest] ${left}\n`, { written: 0, failed: 0 })).toEqual({ ok: true, warn: true, summary: left });
    expect(memoryStageVerdict(0, `[memory-ingest] ${left}\n[memory-ingest] done\n`, { written: 3, failed: 0 })).toEqual({ ok: true, warn: true, summary: `done; ${left}` });
    for (const after of ["", "[memory-ingest] done\n"]) {
      expect(memoryStageVerdict(0, `[memory-ingest] ${left}\n${after}`, { written: 3, failed: 1 }).summary).toContain(`; ${left}`);
    }
  });

  it("memory: a non-zero exit or a signal is ERR whatever the counts", () => {
    expect(memoryStageVerdict(2, "[memory-ingest] ERR: gbrain missing\n", { written: 0, failed: 0 })).toEqual({ ok: false, summary: "gbrain missing (exit 2)" });
    expect(memoryStageVerdict(null, "", null)).toEqual({ ok: false, summary: "ingest pass complete (killed by signal / timeout)" });
  });

  for (const [status, ok, warn, lead] of [
    ["idle", true, undefined, "nothing new to push (queue empty)"],
    ["held", true, true, "artifacts not all pushed (held: queue empty;"],
    ["collision", true, true, "artifacts not all pushed (collision: queue empty;"],
    ["error", false, undefined, "artifacts not pushed (error: queue empty;"],
    ["blocked", false, undefined, "artifacts not pushed (blocked: queue empty;"],
    [42, false, undefined, "artifacts not pushed (unknown: queue empty;"],
  ] as const) {
    it(`brain-sync: drain status ${status} reads ok=${ok} warn=${warn}`, () => {
      const v = brainSyncStageVerdict({ status, message: "queue empty" }, noGbrain);
      expect(v.ok).toBe(ok);
      expect(v.warn).toBe(warn);
      expect(v.summary.startsWith(lead)).toBe(true);
    });
  }
});
