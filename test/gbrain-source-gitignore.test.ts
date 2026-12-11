/**
 * Unit tests for `ensureGbrainSourceGitignored` in `bin/gstack-gbrain-sync.ts`.
 *
 * Ensures `.gbrain-source` is ignored via the repository's local
 * `git rev-parse --git-path info/exclude` (common gitdir across main checkout,
 * subdirectories, and linked worktrees) without ever creating or mutating a
 * tracked `.gitignore`.
 */

import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  chmodSync,
  statSync,
} from "fs";
import { spawnSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";

import { ensureGbrainSourceGitignored } from "../bin/gstack-gbrain-sync";

describe("ensureGbrainSourceGitignored", () => {
  let base: string;
  let root: string;
  let home: string;
  const saved: Record<string, string | undefined> = {};
  const ISOLATED = [
    "HOME",
    "XDG_CONFIG_HOME",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
  ] as const;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "gstack-gbrain-gitignore-"));
    root = join(base, "repo");
    home = join(base, "home");
    mkdirSync(root, { recursive: true });
    mkdirSync(home, { recursive: true });
    for (const key of ISOLATED) saved[key] = process.env[key];
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = join(home, ".config");
    delete process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
    delete process.env.GIT_COMMON_DIR;
    delete process.env.GIT_INDEX_FILE;
  });

  afterEach(() => {
    for (const key of ISOLATED) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(base, { recursive: true, force: true });
  });

  const gitIn = (cwd: string, ...args: string[]) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf-8", timeout: 10_000 });
    expect(r.status).toBe(0);
    return r;
  };

  const git = (...args: string[]) => gitIn(root, ...args);

  const commitAll = (cwd: string, message: string) => {
    gitIn(cwd, "-c", "user.name=Test User", "-c", "user.email=test@example.com", "commit", "-q", "-m", message);
  };

  const initRepo = () => {
    git("init", "-q");
  };

  const checkIgnored = (cwd: string) =>
    spawnSync("git", ["check-ignore", "-q", "--", ".gbrain-source"], {
      cwd,
      encoding: "utf-8",
      timeout: 10_000,
    }).status === 0;

  it("writes to .git/info/exclude without modifying tracked .gitignore and is idempotent", () => {
    initRepo();
    const gitignorePath = join(root, ".gitignore");
    const originalGitignore = "node_modules\n.env\n";
    writeFileSync(gitignorePath, originalGitignore);
    git("add", ".gitignore");
    commitAll(root, "init");

    writeFileSync(join(root, ".gbrain-source"), "gstack-code-sample\n");
    expect(git("status", "--porcelain").stdout.trim()).toBe("?? .gbrain-source");

    ensureGbrainSourceGitignored(root);

    const excludePath = join(root, ".git", "info", "exclude");
    const firstExclude = readFileSync(excludePath, "utf-8");
    expect(readFileSync(gitignorePath, "utf-8")).toBe(originalGitignore);
    expect(firstExclude.split(/\r?\n/).filter((l) => l.trim() === ".gbrain-source")).toHaveLength(1);
    expect(checkIgnored(root)).toBe(true);
    expect(git("status", "--porcelain").stdout.trim()).toBe("");

    // Second call must be a byte-identical no-op.
    ensureGbrainSourceGitignored(root);
    expect(readFileSync(excludePath, "utf-8")).toBe(firstExclude);
    expect(readFileSync(gitignorePath, "utf-8")).toBe(originalGitignore);
  });

  it("writes to .git/info/exclude without creating .gitignore when none exists", () => {
    initRepo();
    const gitignorePath = join(root, ".gitignore");
    expect(existsSync(gitignorePath)).toBe(false);

    ensureGbrainSourceGitignored(root);

    expect(existsSync(gitignorePath)).toBe(false);
    const excludePath = join(root, ".git", "info", "exclude");
    expect(readFileSync(excludePath, "utf-8")).toContain(".gbrain-source\n");
    expect(checkIgnored(root)).toBe(true);
  });

  it("appends cleanly to info/exclude with or without trailing newline and creates missing info dir", () => {
    initRepo();
    const excludePath = join(root, ".git", "info", "exclude");

    // Without trailing newline
    writeFileSync(excludePath, "*.log\n.DS_Store");
    ensureGbrainSourceGitignored(root);
    expect(readFileSync(excludePath, "utf-8")).toBe("*.log\n.DS_Store\n.gbrain-source\n");

    // With trailing newline
    writeFileSync(excludePath, "*.log\n.DS_Store\n");
    ensureGbrainSourceGitignored(root);
    expect(readFileSync(excludePath, "utf-8")).toBe("*.log\n.DS_Store\n.gbrain-source\n");

    // Missing info/ directory
    rmSync(join(root, ".git", "info"), { recursive: true, force: true });
    ensureGbrainSourceGitignored(root);
    expect(readFileSync(excludePath, "utf-8")).toBe(".gbrain-source\n");
    expect(checkIgnored(root)).toBe(true);
  });

  it("leaves .gitignore and info/exclude untouched when tracked .gitignore already ignores the pin", () => {
    initRepo();
    const gitignorePath = join(root, ".gitignore");
    const excludePath = join(root, ".git", "info", "exclude");
    const originalExclude = readFileSync(excludePath, "utf-8");

    // Wildcard pattern in tracked .gitignore
    const wildcardGitignore = "# ignore-everything base\n*\n";
    writeFileSync(gitignorePath, wildcardGitignore);
    git("add", "-f", ".gitignore");

    ensureGbrainSourceGitignored(root);

    expect(readFileSync(gitignorePath, "utf-8")).toBe(wildcardGitignore);
    expect(readFileSync(excludePath, "utf-8")).toBe(originalExclude);

    // Exact pattern in tracked .gitignore
    const exactGitignore = "node_modules\n.gbrain-source\n";
    writeFileSync(gitignorePath, exactGitignore);
    git("add", "-f", ".gitignore");

    ensureGbrainSourceGitignored(root);

    expect(readFileSync(gitignorePath, "utf-8")).toBe(exactGitignore);
    expect(readFileSync(excludePath, "utf-8")).toBe(originalExclude);
  });

  it("leaves info/exclude untouched when it already ignores the pin, and fixes non-matching leading spaces", () => {
    initRepo();
    const excludePath = join(root, ".git", "info", "exclude");

    // Exact line
    const exact = "# local\n.gbrain-source\n";
    writeFileSync(excludePath, exact);
    ensureGbrainSourceGitignored(root);
    expect(readFileSync(excludePath, "utf-8")).toBe(exact);

    // Wildcard line
    const wildcard = "# local\n.*\n";
    writeFileSync(excludePath, wildcard);
    ensureGbrainSourceGitignored(root);
    expect(readFileSync(excludePath, "utf-8")).toBe(wildcard);

    // Trailing spaces are ignored by Git, so .gbrain-source is already ignored.
    const trailingSpaces = "node_modules\n.gbrain-source   \n";
    writeFileSync(excludePath, trailingSpaces);
    expect(checkIgnored(root)).toBe(true);
    ensureGbrainSourceGitignored(root);
    expect(readFileSync(excludePath, "utf-8")).toBe(trailingSpaces);

    // Leading spaces are literal in Git ignore rules (do not match .gbrain-source),
    // so ensureGbrainSourceGitignored appends a real rule and becomes idempotent.
    const leadingSpaces = "node_modules\n  .gbrain-source  \n";
    writeFileSync(excludePath, leadingSpaces);
    expect(checkIgnored(root)).toBe(false);
    ensureGbrainSourceGitignored(root);
    expect(readFileSync(excludePath, "utf-8")).toBe(leadingSpaces + ".gbrain-source\n");
    expect(checkIgnored(root)).toBe(true);
    ensureGbrainSourceGitignored(root);
    expect(readFileSync(excludePath, "utf-8")).toBe(leadingSpaces + ".gbrain-source\n");
    expect(existsSync(join(root, ".gitignore"))).toBe(false);
  });

  it("still writes repo-local info/exclude when only user global excludes ignore the pin", () => {
    initRepo();
    const gitignorePath = join(root, ".gitignore");
    const originalGitignore = "node_modules\n";
    writeFileSync(gitignorePath, originalGitignore);
    git("add", ".gitignore");

    const excludes = join(home, "global-excludes");
    writeFileSync(excludes, ".gbrain-source\n");
    writeFileSync(join(home, ".gitconfig"), `[core]\n\texcludesFile = ${JSON.stringify(excludes)}\n`);
    expect(checkIgnored(root)).toBe(true);

    ensureGbrainSourceGitignored(root);

    expect(readFileSync(gitignorePath, "utf-8")).toBe(originalGitignore);
    const excludePath = join(root, ".git", "info", "exclude");
    expect(readFileSync(excludePath, "utf-8")).toContain(".gbrain-source\n");
  });

  it("handles untracked .gitignore and negated patterns without touching .gitignore", () => {
    initRepo();
    const gitignorePath = join(root, ".gitignore");
    const excludePath = join(root, ".git", "info", "exclude");

    // Untracked .gitignore with '*' -> still writes info/exclude, leaves .gitignore untouched.
    writeFileSync(gitignorePath, "*\n");
    ensureGbrainSourceGitignored(root);
    expect(readFileSync(gitignorePath, "utf-8")).toBe("*\n");
    expect(readFileSync(excludePath, "utf-8")).toContain(".gbrain-source\n");

    // Negation inside info/exclude after an earlier .gbrain-source -> appends .gbrain-source so git ignores it, then idempotent.
    rmSync(gitignorePath);
    writeFileSync(excludePath, ".gbrain-source\n!.gbrain-source\n");
    expect(checkIgnored(root)).toBe(false);
    ensureGbrainSourceGitignored(root);
    expect(readFileSync(excludePath, "utf-8")).toBe(".gbrain-source\n!.gbrain-source\n.gbrain-source\n");
    expect(checkIgnored(root)).toBe(true);
    ensureGbrainSourceGitignored(root);
    expect(readFileSync(excludePath, "utf-8")).toBe(".gbrain-source\n!.gbrain-source\n.gbrain-source\n");

    // Negated pattern in tracked .gitignore -> leaves .gitignore untouched, warns about the override,
    // and writes info/exclude once idempotently.
    writeFileSync(excludePath, "");
    writeFileSync(gitignorePath, "*\n!.gbrain-source\n");
    git("add", "-f", ".gitignore");
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      ensureGbrainSourceGitignored(root);
      expect(readFileSync(gitignorePath, "utf-8")).toBe("*\n!.gbrain-source\n");
      expect(readFileSync(excludePath, "utf-8")).toBe(".gbrain-source\n");
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain(".gitignore");
      expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain("!.gbrain-source");
      ensureGbrainSourceGitignored(root);
      expect(readFileSync(excludePath, "utf-8")).toBe(".gbrain-source\n");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("resolves common info/exclude for linked git worktrees and subdirectories", () => {
    initRepo();
    const gitignorePath = join(root, ".gitignore");
    const originalGitignore = "node_modules\n";
    writeFileSync(gitignorePath, originalGitignore);
    git("add", ".gitignore");
    commitAll(root, "init");

    const wt1 = join(base, "wt1");
    const wt2 = join(base, "wt2");
    git("worktree", "add", "-q", "-b", "wt1", wt1);
    git("worktree", "add", "-q", "-b", "wt2", wt2);

    writeFileSync(join(wt1, ".gbrain-source"), "pin-wt1\n");
    writeFileSync(join(wt2, ".gbrain-source"), "pin-wt2\n");

    ensureGbrainSourceGitignored(wt1);

    // Common exclude file lives in the main repo's .git/info/exclude and covers every worktree.
    const commonExclude = join(root, ".git", "info", "exclude");
    expect(readFileSync(commonExclude, "utf-8")).toContain(".gbrain-source\n");
    expect(readFileSync(join(wt1, ".gitignore"), "utf-8")).toBe(originalGitignore);
    expect(readFileSync(join(wt2, ".gitignore"), "utf-8")).toBe(originalGitignore);
    expect(readFileSync(gitignorePath, "utf-8")).toBe(originalGitignore);

    expect(checkIgnored(root)).toBe(true);
    expect(checkIgnored(wt1)).toBe(true);
    expect(checkIgnored(wt2)).toBe(true);
    expect(gitIn(wt1, "status", "--porcelain").stdout.trim()).toBe("");
    expect(gitIn(wt2, "status", "--porcelain").stdout.trim()).toBe("");

    // Subdirectory inside a repo resolves the same common exclude without creating a local .gitignore.
    writeFileSync(commonExclude, "");
    const subdir = join(root, "packages", "app");
    mkdirSync(subdir, { recursive: true });
    ensureGbrainSourceGitignored(subdir);

    expect(existsSync(join(subdir, ".gitignore"))).toBe(false);
    expect(readFileSync(gitignorePath, "utf-8")).toBe(originalGitignore);
    expect(readFileSync(commonExclude, "utf-8")).toContain(".gbrain-source\n");
    expect(checkIgnored(root)).toBe(true);

    // Root-anchored /.gbrain-source in tracked .gitignore is recognized even when called from a subdirectory.
    writeFileSync(commonExclude, "");
    writeFileSync(gitignorePath, "node_modules\n/.gbrain-source\n");
    git("add", ".gitignore");
    ensureGbrainSourceGitignored(subdir);
    expect(readFileSync(commonExclude, "utf-8")).toBe("");
  });

  it("is a no-op outside a git repository and does not create .gitignore", () => {
    const nonGit = join(base, "not-a-repo");
    mkdirSync(nonGit, { recursive: true });

    expect(() => ensureGbrainSourceGitignored(nonGit)).not.toThrow();
    expect(existsSync(join(nonGit, ".gitignore"))).toBe(false);
    expect(existsSync(join(nonGit, ".git"))).toBe(false);
  });

  it("appends without corrupting existing non-UTF-8 bytes in info/exclude", () => {
    initRepo();
    const excludePath = join(root, ".git", "info", "exclude");
    const rawPrefix = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a, 0x2a, 0x2e, 0x62, 0x61, 0x6b]);
    writeFileSync(excludePath, rawPrefix);

    ensureGbrainSourceGitignored(root);

    const actual = readFileSync(excludePath);
    const expected = Buffer.concat([rawPrefix, Buffer.from("\n.gbrain-source\n", "utf-8")]);
    expect(Buffer.compare(actual, expected)).toBe(0);
    expect(checkIgnored(root)).toBe(true);
  });

  it("handles repo paths with spaces and embedded newlines", () => {
    const spacedRepo = join(base, "repo with spaces");
    mkdirSync(spacedRepo, { recursive: true });
    gitIn(spacedRepo, "init", "-q");
    ensureGbrainSourceGitignored(spacedRepo);
    expect(existsSync(join(spacedRepo, ".gitignore"))).toBe(false);
    expect(checkIgnored(spacedRepo)).toBe(true);

    if (process.platform !== "win32") {
      const nlRepo = join(base, "repo\nwith-newline");
      mkdirSync(nlRepo, { recursive: true });
      gitIn(nlRepo, "init", "-q");
      ensureGbrainSourceGitignored(nlRepo);
      expect(existsSync(join(nlRepo, ".gitignore"))).toBe(false);
      expect(checkIgnored(nlRepo)).toBe(true);
    }
  });

  it("warns and does not throw when info/exclude is read-only", () => {
    initRepo();
    const excludePath = join(root, ".git", "info", "exclude");
    writeFileSync(excludePath, "# local excludes\n");
    const originalMode = statSync(excludePath).mode;
    chmodSync(excludePath, 0o444);
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(() => ensureGbrainSourceGitignored(root)).not.toThrow();
      expect(existsSync(join(root, ".gitignore"))).toBe(false);
      if (process.getuid?.() !== 0) {
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain("info");
      }
    } finally {
      warnSpy.mockRestore();
      chmodSync(excludePath, originalMode);
    }
  });
});
