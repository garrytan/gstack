/**
 * Tests for lib/code-intelligence — the OPTIONAL, repo-oriented provider contract
 * with three REAL adapters (GBrain CLI, Graphify CLI, Sourcebot HTTP) and the
 * selection store the `gstack-code-intelligence` CLI drives.
 *
 * The Graphify and Sourcebot expectations here are pinned to the REAL formats
 * captured from live tools (graphify 0.9.23 NODE/EDGE query output; Sourcebot v5
 * `/api/search` response + Bearer auth), not invented shapes.
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { canRevokeReads } from "./helpers/fs-caps";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync, spawnSync } from "child_process";
import { sha256Hex } from "../lib/egress-receipt.js";
import {
  REQUIRED_CAPABILITIES,
  detectAvailable,
  GbrainProvider,
  GraphifyProvider,
  SourcebotProvider,
  parseGbrainSearch,
  parseGraphifyQuery,
  parseSourcebotSearch,
  readSelection,
  setProvider,
  setConsent,
  hasConsent,
  sendVerdict,
  firstUse,
  isKeptOut,
  setRoot,
  getRoot,
  resolveSelectedProvider,
  RECOMMENDED_ORDER,
  shouldOfferIndexing,
  trackedFileCount,
  LARGE_REPO_FILE_THRESHOLD,
} from "../lib/code-intelligence";

function isolateGitRemote(repo: string, url: string): void {
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: repo, encoding: "utf8", timeout: 10_000,
  }).trim();
  expect(git("config", "--get", "remote.origin.url")).toBe(url);
  git("config", "--local", `url.${url}.insteadOf`, url);
  expect(git("remote", "get-url", "origin")).toBe(url);
}

describe("capability matrix", () => {
  test("every provider advertises the four required capabilities", () => {
    for (const p of [new GbrainProvider(), new SourcebotProvider(), new GraphifyProvider()]) {
      for (const cap of REQUIRED_CAPABILITIES) expect(p.has(cap)).toBe(true);
    }
  });

  test("only GBrain advertises the document ops; local flags are right", () => {
    const g = new GbrainProvider();
    expect(g.local).toBe(false);
    for (const cap of ["add", "delete", "export"] as const) expect(g.has(cap)).toBe(true);

    const s = new SourcebotProvider({ baseUrl: "http://localhost:3000" });
    expect(s.local).toBe(true); // loopback → content stays on machine
    expect(s.has("add")).toBe(false);
    expect(new SourcebotProvider({ baseUrl: "https://sb.example.com" }).local).toBe(false);

    const gf = new GraphifyProvider();
    expect(gf.local).toBe(true);
    expect(gf.has("export")).toBe(true);
    expect(gf.has("add")).toBe(false);
  });

  test("RECOMMENDED_ORDER puts GBrain first", () => {
    expect([...RECOMMENDED_ORDER]).toEqual(["gbrain", "sourcebot", "graphify"]);
  });
});

describe("parsers (pinned to real tool output)", () => {
  test("parseGbrainSearch (text surface)", () => {
    const hits = parseGbrainSearch("[0.91] slug/a -- one\nbanner\n[0.05] slug/b -- low", 0.1, 10);
    expect(hits).toEqual([{ ref: "slug/a", score: 0.91, snippet: "one", kind: "document" }]);
  });

  test("parseGraphifyQuery reads file:line from real NODE/EDGE lines", () => {
    // Verbatim shape from graphify 0.9.23 `query ... --graph`.
    const real = [
      "Traversal: BFS depth=2 | Start: ['query()'] | Context: call (heuristic) | 4 nodes found",
      "",
      "NODE query() [src=db.py loc=L4 community=login]",
      "EDGE query() --calls [EXTRACTED context=call]--> login() at=auth.py:L8",
    ].join("\n");
    const hits = parseGraphifyQuery(real, 10);
    expect(hits.map((h) => h.ref)).toEqual(["db.py:L4", "auth.py:L8"]); // NOT "graphify"
    expect(hits.every((h) => h.kind === "graph-node")).toBe(true);
    // The Traversal header must NOT become a bogus hit.
    expect(hits.some((h) => h.snippet?.startsWith("Traversal:"))).toBe(false);
  });

  test("parseSourcebotSearch maps files to file:line hits (real v5 shape)", () => {
    const real = {
      files: [
        {
          fileName: { text: "src/checksum.ts", matchRanges: [] },
          repository: "github.com/example/sb-sample",
          chunks: [{ content: "export function computeChecksum(data: string): number {", matchRanges: [{ start: { byteOffset: 58, column: 17, lineNumber: 2 } }] }],
        },
      ],
    };
    expect(parseSourcebotSearch(real, 10)).toEqual([
      { ref: "src/checksum.ts:2", snippet: "export function computeChecksum(data: string): number {", kind: "file" },
    ]);
    expect(parseSourcebotSearch("nope", 10)).toEqual([]);
  });
});

describe("selection store + provider-OFF", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-home-"));
    env = { ...process.env, GSTACK_HOME: home };
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  test("no selection = provider-OFF (null)", () => {
    expect(readSelection(env).provider).toBeNull();
    expect(resolveSelectedProvider({ env })).toBeNull();
  });

  test("select persists and resolves the provider", () => {
    setProvider("graphify", env);
    expect(readSelection(env).provider).toBe("graphify");
    expect(resolveSelectedProvider({ env })?.id).toBe("graphify");
  });

  test("choosing a provider covers every repository; without one nothing is covered", () => {
    const repo = path.join(home, "repoA");
    setConsent(repo, true, env);
    expect(hasConsent(repo, env)).toBe(false);
    setProvider("gbrain", env);
    expect(hasConsent(repo, env)).toBe(true);
    expect(hasConsent(path.join(home, "repoB"), env)).toBe(true);
    setProvider(null, env);
    expect(hasConsent(repo, env)).toBe(false);
    fs.writeFileSync(path.join(home, "code-intelligence.json"), "{");
    expect(hasConsent(repo, env)).toBe(false);
  });

  test("a no covers the repository's folders, worktrees and other clones, even after the folder is gone", () => {
    const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd, timeout: 30_000, stdio: "ignore" });
    const clone = (name: string, url: string): string => {
      const dir = path.join(home, name);
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      git(dir, "init", "-q", ".");
      git(dir, "remote", "add", "origin", url);
      return dir;
    };
    setProvider("gbrain", env);
    const kept = clone("kept", "https://example.invalid/Acme/widget.git");
    const twin = clone("twin", "git@example.invalid:acme/widget.git");
    const other = clone("other", "https://example.invalid/acme/gadget.git");
    git(kept, "commit", "-q", "--allow-empty", "-m", "start");
    const worktree = path.join(home, "kept-worktree");
    git(kept, "worktree", "add", "-q", worktree);
    setConsent(kept, false, env);
    for (const repo of [kept, path.join(kept, "src"), worktree, twin, path.join(twin, "src")]) {
      expect(hasConsent(repo, env), repo).toBe(false);
      expect(hasConsent(repo, env, "read"), repo).toBe(false);
    }
    expect(hasConsent(other, env)).toBe(true);
    fs.rmSync(kept, { recursive: true, force: true });
    expect(hasConsent(twin, env)).toBe(false);
    setConsent(twin, true, env);
    expect(hasConsent(twin, env)).toBe(true);
    expect(hasConsent(path.join(twin, "src"), env)).toBe(true);
  });

  test("a no recorded by an older gstack, with no stored origin, still covers another clone", () => {
    const url = "https://example.invalid/acme/widget.git";
    const [a, b] = ["a", "b"].map((name) => {
      const dir = path.join(home, name);
      fs.mkdirSync(dir);
      execFileSync("git", ["init", "-q", dir], { timeout: 30_000 });
      execFileSync("git", ["-C", dir, "remote", "add", "origin", url], { timeout: 30_000 });
      return dir;
    });
    fs.writeFileSync(path.join(home, "code-intelligence.json"), JSON.stringify({ provider: "gbrain", consents: { [a]: false } }));
    expect(hasConsent(b, env)).toBe(false);
  });

  const cloneOf = (name: string, url = "https://example.invalid/acme/widget.git"): string => {
    const dir = path.join(home, name);
    fs.mkdirSync(dir);
    execFileSync("git", ["init", "-q", dir], { timeout: 30_000 });
    execFileSync("git", ["-C", dir, "remote", "add", "origin", url], { timeout: 30_000 });
    return dir;
  };

  test("the newest answer wins: a no replaces an older yes on another clone, and a later yes replaces the no", () => {
    setProvider("gbrain", env);
    const [first, second] = [cloneOf("first"), cloneOf("second")];
    const other = cloneOf("other", "https://example.invalid/acme/gadget.git");
    for (const repo of [first, other]) setConsent(repo, true, env);
    setConsent(second, false, env);
    expect(hasConsent(first, env)).toBe(false);
    expect(readSelection(env).consents[other]).toBe(true);
    setConsent(first, true, env);
    expect(hasConsent(first, env)).toBe(true);
  });

  test("a no given from a subfolder or through a symlink replaces the yes on the repository", () => {
    setProvider("gbrain", env);
    const repo = cloneOf("repo");
    const sub = path.join(repo, "sub"), link = path.join(home, "link");
    fs.mkdirSync(sub);
    fs.symlinkSync(repo, link);
    setConsent(repo, true, env);
    setConsent(sub, false, env);
    expect(hasConsent(repo, env)).toBe(false);
    setConsent(link, false, env);
    setConsent(repo, true, env);
    expect(hasConsent(link, env)).toBe(true);
    setConsent(link, false, env);
    expect(hasConsent(link, env)).toBe(false);
    expect(hasConsent(repo, env)).toBe(false);
    fs.writeFileSync(path.join(home, "code-intelligence.json"), JSON.stringify({ provider: "gbrain", consents: { [link]: false, [repo]: true } }));
    expect(hasConsent(repo, env)).toBe(false);
  });

  test("the first-use notice is remembered without writing the file that holds the answers", () => {
    setProvider("gbrain", env);
    const store = path.join(home, "code-intelligence.json");
    const before = fs.statSync(store);
    const repo = cloneOf("repo");
    expect(firstUse(repo, env)).toBe(true);
    expect(firstUse(repo, env)).toBe(false);
    const after = fs.statSync(store);
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
  });

  test("when Git cannot read the repository, a no or a deny elsewhere is not skipped: nothing is sent", () => {
    setProvider("gbrain", env);
    const [kept, broken] = [cloneOf("kept"), cloneOf("broken")];
    fs.writeFileSync(path.join(broken, ".git", "config"), "[remote\n");
    expect(hasConsent(broken, env)).toBe(true);
    setConsent(kept, false, env);
    expect(sendVerdict(broken, env)).toBe("unreadable");
    expect(sendVerdict(broken, env, "read")).toBe("unreadable");
    fs.rmSync(path.join(home, "code-intelligence.json"));
    setProvider("gbrain", env);
    execFileSync(path.join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy"), ["set", "https://example.invalid/acme/widget.git", "deny"], { env, encoding: "utf-8", timeout: 30_000 });
    expect(sendVerdict(broken, env)).toBe("unreadable");
    expect(() => setConsent(broken, false, env)).toThrow("Git could not read");
    expect(readSelection(env).consents[broken]).toBe(false);
  });

  test("a .git that is broken counts as unreadable, not as no repository", () => {
    setProvider("gbrain", env);
    const kept = cloneOf("kept");
    const [headless, orphan, plain] = ["headless", "orphan", "plain"].map((name) => path.join(home, name));
    cloneOf("headless");
    fs.rmSync(path.join(headless, ".git", "HEAD"));
    fs.mkdirSync(path.join(orphan, "src"), { recursive: true });
    fs.writeFileSync(path.join(orphan, ".git"), "gitdir: /nonexistent/worktrees/orphan\n");
    fs.mkdirSync(plain);
    setConsent(kept, false, env);
    for (const repo of [headless, orphan, path.join(orphan, "src")]) expect(sendVerdict(repo, env, "read"), repo).toBe("unreadable");
    expect(sendVerdict(plain, env)).toBe("ok");
  });

  test("answers given at the same moment are all kept", async () => {
    setProvider("gbrain", env);
    const repos = Array.from({ length: 8 }, (_, i) => cloneOf(`r${i}`, `https://example.invalid/acme/r${i}.git`));
    const cli = path.join(import.meta.dir, "..", "bin", "gstack-code-intelligence");
    const codes = await Promise.all(repos.map((repo) => Bun.spawn(["bun", cli, "consent", repo, "no"], { env, stdout: "ignore", stderr: "ignore" }).exited));
    expect(codes).toEqual(repos.map(() => 0));
    for (const repo of repos) expect(hasConsent(repo, env), repo).toBe(false);
    expect(fs.existsSync(path.join(home, "code-intelligence.json.lock"))).toBe(false);
  });

  test("a yes recorded for a clone while a no is being given does not outlive the no", () => {
    setProvider("gbrain", env);
    const [clone, repo] = [cloneOf("clone"), cloneOf("repo")];
    const store = path.join(home, "code-intelligence.json"), shims = path.join(home, "shims");
    fs.mkdirSync(shims);
    fs.writeFileSync(path.join(shims, "git"), `#!/bin/sh
printf '%s' '${JSON.stringify({ provider: "gbrain", consents: { [clone]: true } })}' > "${store}"
exec "${Bun.which("git")}" "$@"
`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${shims}:${PATH}`;
    try {
      setConsent(repo, false, env);
    } finally {
      process.env.PATH = PATH;
    }
    expect(readSelection(env).consents).toEqual({ [clone]: true, [repo]: false });
    expect(hasConsent(clone, env)).toBe(false);
  });

  test("a no covers a worktree of a repository with no remote, whatever the worktree's older answer was", () => {
    setProvider("gbrain", env);
    const repo = path.join(home, "local"), worktree = path.join(home, "local-worktree");
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-C", repo, ...a], { timeout: 30_000, stdio: "ignore" });
    fs.mkdirSync(repo);
    git("init", "-q", ".");
    git("commit", "-q", "--allow-empty", "-m", "start");
    git("worktree", "add", "-q", worktree);
    setConsent(worktree, true, env);
    setConsent(repo, false, env);
    expect(hasConsent(worktree, env)).toBe(false);
    setConsent(worktree, true, env);
    expect(hasConsent(worktree, env)).toBe(true);
    expect(hasConsent(repo, env)).toBe(false);
  });

  test("a policy or a no holds under the configured origin when Git rewrites it", () => {
    setProvider("gbrain", env);
    const rewritten = cloneOf("rewritten"), plain = cloneOf("plain");
    execFileSync("git", ["-C", rewritten, "config", "url.https://mirror.invalid/.insteadOf", "https://example.invalid/"], { timeout: 30_000 });
    setConsent(rewritten, false, env);
    expect(hasConsent(plain, env)).toBe(false);
    fs.rmSync(path.join(home, "code-intelligence.json"));
    setProvider("gbrain", env);
    execFileSync(path.join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy"), ["set", "https://example.invalid/acme/widget.git", "deny"], { env, encoding: "utf-8", timeout: 30_000 });
    expect(sendVerdict(rewritten, env)).toBe("policy");
    expect(sendVerdict(cloneOf("signed-in", `https://demo:${"place"}holder@example.invalid/acme/widget.git`), env)).toBe("policy");
  });

  test("a no covers a clone whose URL leaves the user to SSH config, or names the default port", () => {
    setProvider("gbrain", env);
    setConsent(cloneOf("kept"), false, env);
    for (const [i, url] of ["example.invalid:acme/widget", "git@example.invalid:acme/widget.git", "ssh://git@example.invalid:22/acme/widget", "https://example.invalid:443/acme/widget.git", "example.invalid:/acme/widget.git", "git@example.invalid:/acme/widget", ["https://demo", "place@holder@example.invalid/acme/widget"].join(":")].entries()) {
      expect(sendVerdict(cloneOf(`form${i}`, url), env), url).toBe("kept_out");
    }
    expect(sendVerdict(cloneOf("other-port", "https://example.invalid:8443/acme/widget.git"), env)).toBe("ok");
    setConsent(cloneOf("own-port", "ssh://git@example.invalid:2222/acme/tool"), false, env);
    expect(sendVerdict(cloneOf("own-port-no-user", "ssh://example.invalid:2222/acme/tool"), env)).toBe("kept_out");
    setConsent(path.join(home, "form6"), false, env);
    expect(fs.readFileSync(path.join(home, "code-intelligence.json"), "utf-8")).not.toContain("holder");
    fs.rmSync(path.join(home, "code-intelligence.json"));
    setProvider("gbrain", env);
    execFileSync(path.join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy"), ["set", "https://example.invalid/acme/widget", "deny"], { env, encoding: "utf-8", timeout: 30_000 });
    for (const i of [0, 1, 2, 3, 4, 5, 6]) expect(sendVerdict(path.join(home, `form${i}`), env), String(i)).toBe("policy");
  });

  test("the nearest answer wins, so an older no on a folder holds for everything in it", () => {
    const repo = cloneOf("repo");
    fs.mkdirSync(path.join(repo, "private", "src"), { recursive: true });
    fs.writeFileSync(path.join(home, "code-intelligence.json"), JSON.stringify({ provider: "gbrain", consents: { [repo]: true, [path.join(repo, "private")]: false } }));
    expect(sendVerdict(path.join(repo, "private", "src"), env)).toBe("kept_out");
    expect(sendVerdict(repo, env)).toBe("unreadable");
    const cli = (...args: string[]) => spawnSync("bun", [path.join(import.meta.dir, "..", "bin", "gstack-code-intelligence"), ...args], { env: env as Record<string, string>, encoding: "utf-8", timeout: 30_000 });
    expect(cli("index", repo).stderr).toContain(`you marked ${path.join(repo, "private")} "no", and gstack can't leave it out of what it sends from ${repo}`);
    fs.mkdirSync(path.join(repo, "src"));
    expect(sendVerdict(path.join(repo, "src"), env)).toBe("ok");
    expect(cli("consent", repo, "yes").stdout).toContain(`That includes ${path.join(repo, "private")}, which you had marked "no"`);
    for (const dir of [repo, path.join(repo, "private")]) expect(sendVerdict(dir, env)).toBe("ok");
    fs.writeFileSync(path.join(home, "code-intelligence.json"), JSON.stringify({ provider: "gbrain", consents: { [home]: false, [repo]: true } }));
    expect(sendVerdict(path.join(repo, "private", "src"), env)).toBe("ok");
  });

  test("a no on a folder holds in every checkout of its repository", () => {
    const [a, b] = [cloneOf("a"), cloneOf("b")];
    for (const dir of [a, b]) fs.mkdirSync(path.join(dir, "private", "src"), { recursive: true });
    fs.mkdirSync(path.join(b, "public"));
    const store = (consents: Record<string, boolean>) => fs.writeFileSync(path.join(home, "code-intelligence.json"), JSON.stringify({ provider: "gbrain", consents }));
    store({ [path.join(a, "private")]: false, [b]: true });
    expect(["", "private", "private/src", "public"].map((d) => sendVerdict(path.join(b, d), env))).toEqual(["unreadable", "kept_out", "kept_out", "ok"]);
    store({ [path.join(a, "private")]: false, [b]: true, [path.join(b, "private", "src")]: true });
    expect(["private", "private/src"].map((d) => sendVerdict(path.join(b, d), env))).toEqual(["kept_out", "ok"]);
    setConsent(b, true, env);
    expect(["", "private"].map((d) => sendVerdict(path.join(b, d), env))).toEqual(["ok", "ok"]);
  });

  test("a folder is not sent while another repository or a plain folder inside it is marked no", () => {
    setProvider("gbrain", env);
    const parent = cloneOf("parent"), child = cloneOf("parent/child", "https://example.invalid/acme/child.git");
    const plain = path.join(home, "plain"), secret = path.join(plain, "secret");
    fs.mkdirSync(secret, { recursive: true });
    for (const [outer, inner] of [[parent, child], [plain, secret]]) {
      setConsent(inner, false, env);
      expect(sendVerdict(outer, env)).toBe("unreadable");
      setConsent(outer, true, env);
      setConsent(inner, false, env);
      expect(sendVerdict(outer, env)).toBe("unreadable");
      setConsent(outer, true, env);
      expect(sendVerdict(outer, env)).toBe("ok");
    }
    expect(sendVerdict(child, env)).toBe("kept_out");
  });

  test("a folder is not sent with another copy of a repository marked no, until a newer yes", () => {
    setProvider("gbrain", env);
    const secretUrl = "https://example.invalid/acme/secret.git";
    const marked = cloneOf("marked", secretUrl);
    const repo = cloneOf("repo"), plain = path.join(home, "plain");
    fs.mkdirSync(path.join(repo, "child"));
    fs.writeFileSync(path.join(repo, "child", "code.ts"), "code");
    execFileSync("git", ["-C", repo, "add", "child/code.ts"], { timeout: 30_000 });
    fs.mkdirSync(plain);
    execFileSync("git", ["-C", repo, "init", "-q", "child"], { timeout: 30_000 });
    execFileSync("git", ["-C", path.join(repo, "child"), "remote", "add", "origin", secretUrl], { timeout: 30_000 });
    const inPlain = cloneOf("plain/child", secretUrl);
    for (const dir of [repo, plain]) expect(sendVerdict(dir, env)).toBe("ok");
    setConsent(marked, false, env);
    for (const dir of [repo, plain]) {
      expect(sendVerdict(dir, env)).toBe("unreadable");
      setConsent(dir, true, env);
      expect(sendVerdict(dir, env)).toBe("ok");
    }
    expect(sendVerdict(inPlain, env)).toBe("kept_out");
    setConsent(marked, false, env);
    expect(sendVerdict(plain, env)).toBe("unreadable");
    setConsent(inPlain, true, env);
    expect(sendVerdict(plain, env)).toBe("ok");
  });

  test("a folder said yes to earlier is not sent with a copy of a repository marked no since", () => {
    setProvider("gbrain", env);
    const secretUrl = "https://example.invalid/acme/secret.git";
    const [outer, other, late] = ["outer", "other", "late"].map((name) => path.join(home, name)) as [string, string, string];
    for (const dir of [outer, other, late]) fs.mkdirSync(dir);
    cloneOf("outer/copy", secretUrl);
    const elsewhere = cloneOf("elsewhere", secretUrl);
    const inOther = cloneOf("other/copy", secretUrl);
    for (const dir of [outer, late]) setConsent(dir, true, env);
    expect(sendVerdict(outer, env)).toBe("ok");
    setConsent(elsewhere, false, env);
    fs.rmSync(elsewhere, { recursive: true });
    expect(sendVerdict(outer, env)).toBe("unreadable");
    setConsent(inOther, false, env);
    setConsent(other, true, env);
    expect(sendVerdict(other, env)).toBe("ok");
    expect(sendVerdict(outer, env)).toBe("unreadable");
    expect(sendVerdict(late, env)).toBe("ok");
    cloneOf("late/copy", secretUrl);
    expect(sendVerdict(late, env)).toBe("unreadable");
    setConsent(outer, true, env);
    setConsent(outer, true, env);
    expect(sendVerdict(outer, env)).toBe("ok");
    setConsent(outer, false, env);
    expect(sendVerdict(outer, env)).toBe("kept_out");
  });

  test("a yes for a repository settles the copies of it inside that repository too", () => {
    setProvider("gbrain", env);
    const repo = cloneOf("repo"), other = cloneOf("other");
    fs.mkdirSync(path.join(repo, "copy"));
    fs.writeFileSync(path.join(repo, "copy", "code.ts"), "code");
    execFileSync("git", ["-C", repo, "add", "copy/code.ts"], { timeout: 30_000 });
    execFileSync("git", ["-C", repo, "init", "-q", "copy"], { timeout: 30_000 });
    execFileSync("git", ["-C", path.join(repo, "copy"), "remote", "add", "origin", "https://example.invalid/acme/widget.git"], { timeout: 30_000 });
    setConsent(other, false, env);
    setConsent(repo, true, env);
    expect(sendVerdict(repo, env)).toBe("ok");
  });

  test("a folder is not sent with a clone in it whose own folder is marked no in another clone", () => {
    const a = cloneOf("a"), outer = path.join(home, "outer");
    fs.mkdirSync(outer);
    const b = cloneOf("outer/b");
    for (const dir of [a, b]) fs.mkdirSync(path.join(dir, "private"));
    const answers = (consents: Record<string, boolean>) => fs.writeFileSync(path.join(home, "code-intelligence.json"), JSON.stringify({ provider: "gbrain", consents }));
    answers({ [b]: true, [path.join(a, "private")]: false });
    for (const dir of [outer, b]) expect(sendVerdict(dir, env)).toBe("unreadable");
    setConsent(outer, true, env);
    expect(sendVerdict(outer, env)).toBe("ok");
    answers({ [b]: true, [a]: false });
    expect(sendVerdict(outer, env)).toBe("ok");
  });

  test("a repository in a folder whose name begins with a space is seen", () => {
    setProvider("gbrain", env);
    const secretUrl = "https://example.invalid/acme/secret.git";
    const repo = cloneOf("repo"), marked = cloneOf("marked", secretUrl);
    fs.mkdirSync(path.join(repo, " child"));
    fs.writeFileSync(path.join(repo, " child", "code.ts"), "code");
    execFileSync("git", ["-C", repo, "add", " child/code.ts"], { timeout: 30_000 });
    execFileSync("git", ["-C", repo, "init", "-q", " child"], { timeout: 30_000 });
    execFileSync("git", ["-C", path.join(repo, " child"), "remote", "add", "origin", secretUrl], { timeout: 30_000 });
    setConsent(marked, false, env);
    expect(sendVerdict(repo, env)).toBe("unreadable");
  });

  test("a yes for one clone locks no other clone of the same repository", () => {
    const [a, b] = [cloneOf("a"), cloneOf("b")];
    for (const dir of ["private", "public"]) fs.mkdirSync(path.join(a, dir));
    fs.writeFileSync(path.join(home, "code-intelligence.json"), JSON.stringify({ provider: "gbrain", consents: { [a]: true, [b]: true, [path.join(a, "private")]: false } }));
    expect(sendVerdict(path.join(a, "public"), env)).toBe("ok");
    setConsent(b, true, env);
    for (const dir of [a, b, path.join(a, "public")]) expect(sendVerdict(dir, env)).toBe("ok");
  });

  test("a yes Git can only half answer is recorded for the folder alone", () => {
    setProvider("gbrain", env);
    const repo = cloneOf("repo"), other = cloneOf("other", "https://example.invalid/acme/gadget.git");
    setConsent(repo, false, env);
    setConsent(path.join(other, "sub"), false, env);
    fs.mkdirSync(path.join(other, "sub"));
    fs.writeFileSync(path.join(other, ".git", "config"), "[broken");
    expect(() => setConsent(repo, true, env)).toThrow("only, not for its worktrees or other clones");
    fs.writeFileSync(path.join(other, ".git", "config"), "");
    const twin = cloneOf("twin");
    for (const dir of [repo, twin]) expect(sendVerdict(dir, env)).toBe("kept_out");
    setConsent(repo, true, env);
    for (const dir of [repo, twin]) expect(sendVerdict(dir, env)).toBe("ok");
  });

  test("a folder is not sent with a repository in it that a policy limits", () => {
    setProvider("gbrain", env);
    const plain = path.join(home, "plain");
    fs.mkdirSync(plain);
    cloneOf("plain/open");
    cloneOf("plain/child", "https://example.invalid/acme/secret.git");
    const policy = path.join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy");
    const set = (tier: string) => expect(spawnSync("bash", [policy, "set", "https://example.invalid/acme/secret.git", tier], { env: env as Record<string, string>, encoding: "utf-8", timeout: 30_000 }).status).toBe(0);
    for (const tier of ["deny", "read-only"]) {
      set(tier);
      expect(sendVerdict(plain, env)).toBe("policy");
      expect(sendVerdict(plain, env, "read")).toBe("ok");
    }
    set("read-write");
    expect(sendVerdict(plain, env)).toBe("ok");
  });

  test("an older no whose folder is gone holds every unanswered repository back until the user settles it", () => {
    const [gone, clone] = [path.join(home, "gone"), cloneOf("clone")];
    fs.writeFileSync(path.join(home, "code-intelligence.json"), JSON.stringify({ provider: "gbrain", consents: { [gone]: false } }));
    expect(sendVerdict(clone, env)).toBe("unreadable");
    setConsent(gone, false, env);
    expect(sendVerdict(clone, env)).toBe("unreadable");
    const cli = (...args: string[]) => spawnSync("bun", [path.join(import.meta.dir, "..", "bin", "gstack-code-intelligence"), ...args], { env: env as Record<string, string>, encoding: "utf-8", timeout: 30_000 });
    expect(cli("index", clone).stderr).toContain(`you marked ${gone} "no", but that folder is gone`);
    setConsent(clone, true, env);
    expect(sendVerdict(clone, env)).toBe("ok");
    const other = cloneOf("other", "https://example.invalid/acme/gadget.git");
    expect(sendVerdict(other, env)).toBe("unreadable");
    expect(cli("consent", gone, "yes").status).toBe(0);
    expect(sendVerdict(other, env)).toBe("ok");
    const kept = cloneOf("kept", "https://example.invalid/acme/tool.git");
    setConsent(kept, false, env);
    const plain = path.join(home, "plain");
    fs.mkdirSync(plain);
    setConsent(plain, false, env);
    for (const dir of [kept, plain]) {
      fs.rmSync(dir, { recursive: true });
      expect(sendVerdict(other, env)).toBe("ok");
      setConsent(dir, false, env);
      expect(sendVerdict(other, env)).toBe("ok");
    }
    expect(sendVerdict(cloneOf("kept-again", "https://example.invalid/acme/tool.git"), env)).toBe("kept_out");
  });

  test("a no or a deny on any of several origin URLs holds", () => {
    setProvider("gbrain", env);
    const many = cloneOf("many", "https://one.invalid/acme/widget.git");
    for (const url of ["https://example.invalid/acme/widget.git", "https://three.invalid/acme/widget.git"]) execFileSync("git", ["-C", many, "remote", "set-url", "--add", "origin", url], { timeout: 30_000 });
    setConsent(cloneOf("kept"), false, env);
    expect(sendVerdict(many, env)).toBe("kept_out");
    fs.rmSync(path.join(home, "code-intelligence.json"));
    setProvider("gbrain", env);
    execFileSync(path.join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy"), ["set", "https://example.invalid/acme/widget.git", "deny"], { env, encoding: "utf-8", timeout: 30_000 });
    expect(sendVerdict(many, env)).toBe("policy");
  });

  test("the folder's own repository is asked about, even inside a Git hook of another one", () => {
    setProvider("gbrain", env);
    const kept = cloneOf("kept"), other = cloneOf("other", "https://example.invalid/acme/gadget.git");
    setConsent(kept, false, env);
    fs.writeFileSync(path.join(home, "code-intelligence.json"), JSON.stringify({ ...readSelection(env), consents: {} }));
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
    Object.assign(process.env, { GIT_DIR: path.join(other, ".git"), GIT_WORK_TREE: other });
    try {
      expect(sendVerdict(kept, env)).toBe("kept_out");
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  test("a damaged trust policy blocks the send and is left as it is", () => {
    setProvider("gbrain", env);
    const repo = cloneOf("repo"), policy = path.join(home, "gbrain-repo-policy.json");
    fs.writeFileSync(policy, "{");
    expect(sendVerdict(repo, env)).toBe("policy");
    expect(sendVerdict(repo, env)).toBe("policy");
    expect(fs.readFileSync(policy, "utf-8")).toBe("{");
  });

  test("answers behind a link whose target is away are not lost, and the link stays", () => {
    const repo = cloneOf("linked");
    setConsent(repo, false, env);
    const store = path.join(home, "code-intelligence.json"), away = path.join(home, "away.json");
    fs.renameSync(store, path.join(home, "kept.json"));
    fs.symlinkSync(away, store);
    expect(() => isKeptOut(repo, env)).toThrow("may keep repositories out");
    expect(() => setProvider("gbrain", env)).toThrow("may keep repositories out");
    fs.renameSync(path.join(home, "kept.json"), away);
    expect(isKeptOut(repo, env)).toBe(true);
  });

  test("answers that cannot be read are never treated as none, and are not overwritten", () => {
    const store = path.join(home, "code-intelligence.json");
    const repo = cloneOf("repo");
    for (const damaged of ["", "null", '[]', '1', '{"consents":[]}', '{"consents":null}', '{"keptOut":null}', '{"keptOut":{}}', '{"consents":{"/r":"false"}}', '{"keptOut":[1]}']) {
      fs.writeFileSync(store, damaged);
      expect(() => isKeptOut(repo, env), damaged).toThrow("could not be read");
    }
    fs.writeFileSync(store, '{"consents":{');
    expect(() => isKeptOut(repo, env)).toThrow("could not be read");
    expect(() => setProvider("gbrain", env)).toThrow("could not be read");
    expect(() => setConsent(repo, false, env)).toThrow("could not be read");
    expect(fs.readFileSync(store, "utf-8")).toBe('{"consents":{');
    expect(hasConsent(repo, env)).toBe(false);
  });

  test("indexed root persists per provider (so search reads the same graph)", () => {
    expect(getRoot("graphify", env)).toBeUndefined();
    setRoot("graphify", "/tmp/some/repo", env);
    expect(getRoot("graphify", env)).toBe(path.resolve("/tmp/some/repo"));
  });

  test("select none records the decline; selecting a provider clears it", () => {
    setProvider(null, env);
    expect(readSelection(env).declined).toBe(true);
    setProvider("graphify", env);
    expect(readSelection(env).declined).toBe(false);
  });
});

describe("session-start indexing offer (suggest)", () => {
  let home: string;
  let repo: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-home-"));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "ci-repo-"));
    env = { ...process.env, GSTACK_HOME: home };
    Bun.spawnSync(["git", "init", "-q", repo], { timeout: 30_000 });
    for (const name of ["a.ts", "b.ts", "c.ts"]) fs.writeFileSync(path.join(repo, name), "x\n");
    Bun.spawnSync(["git", "-C", repo, "add", "-A"], { timeout: 30_000 });
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });

  test("offers exactly once: large repo with no prior decision", () => {
    const s = shouldOfferIndexing(repo, { env, threshold: 3 });
    expect(s).toEqual({ offer: true, reason: "large-repo", fileCount: 3, threshold: 3 });
  });

  test("small repo → no offer", () => {
    expect(shouldOfferIndexing(repo, { env, threshold: 4 }).reason).toBe("small-repo");
  });

  test("not a git repo → no offer", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-plain-"));
    try {
      expect(shouldOfferIndexing(dir, { env, threshold: 0 }).reason).toBe("not-a-repo");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("provider already selected → no offer", () => {
    setProvider("graphify", env);
    expect(shouldOfferIndexing(repo, { env, threshold: 3 }).reason).toBe("provider-selected");
  });

  test("explicit decline → never asked again", () => {
    setProvider(null, env);
    expect(shouldOfferIndexing(repo, { env, threshold: 3 }).reason).toBe("declined");
  });

  test("trackedFileCount counts git-tracked files only", () => {
    fs.writeFileSync(path.join(repo, "untracked.ts"), "x\n");
    expect(trackedFileCount(repo)).toBe(3);
  });
});

describe("egress consent gate", () => {
  test("GBrain (non-local) registerSource without consent → PROVIDER_NOT_CONSENTED", async () => {
    await expect(new GbrainProvider().registerSource({ id: "code", path: "/repo" })).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONSENTED",
    });
  });

  test.skipIf(process.platform === "win32")("GBrain registerSource refuses a covering ancestor source so refresh cannot sync sibling repos", async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-gb-anc-bin-"));
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "ci-gb-anc-parent-"));
    const child = path.join(parent, "consented-repo");
    fs.mkdirSync(child, { recursive: true });
    fs.writeFileSync(
      path.join(binDir, "gbrain"),
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "sources" && args[1] === "list") {
  console.log(JSON.stringify({ sources: [{ id: "workspace", local_path: ${JSON.stringify(parent)}, page_count: 10 }] }));
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o755 },
    );
    const prevGstackHome = process.env.GSTACK_HOME;
    process.env.GSTACK_HOME = binDir;
    try {
      await expect(
        new GbrainProvider().registerSource(
          { id: "gstack-code-consented-repo-1234", path: child },
          {
            consented: true,
            env: { ...process.env, PATH: `${binDir}:${process.env.PATH || ""}`, HOME: binDir, GSTACK_HOME: binDir, GSTACK_STATE_ROOT: binDir },
          },
        ),
      ).rejects.toMatchObject({
        code: "PROVIDER_ERROR",
        message: expect.stringContaining('covering ancestor source "workspace"'),
      });
    } finally {
      if (prevGstackHome === undefined) delete process.env.GSTACK_HOME;
      else process.env.GSTACK_HOME = prevGstackHome;
      fs.rmSync(binDir, { recursive: true, force: true });
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test("Graphify (local) is exempt from the egress gate", async () => {
    await expect(
      new GraphifyProvider({ env: { PATH: "/nonexistent" } }).registerSource({ id: "r", path: os.tmpdir() }),
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });
});

describe("Graphify adapter (fake graphify shim, real NODE/EDGE format)", () => {
  let binDir: string;
  let repo: string;
  function env(): NodeJS.ProcessEnv {
    return { PATH: `${binDir}:${process.env.PATH}` };
  }
  beforeEach(() => {
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-gf-bin-"));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "ci-gf-repo-"));
    // Shim emulates real graphify 0.9.23: `update <path>` writes graph.json (no LLM);
    // `query <q> --graph <path>` prints NODE/EDGE lines.
    fs.writeFileSync(
      path.join(binDir, "graphify"),
      `#!/usr/bin/env bash
case "$1" in
  --version) echo "graphify 0.9.23"; exit 0;;
  update) mkdir -p "$2/graphify-out"; echo '{"nodes":[1,2,3,4,5],"edges":[]}' > "$2/graphify-out/graph.json"; echo "Rebuilt: 5 nodes, 8 edges"; exit 0;;
  query)
    echo "Traversal: BFS depth=2 | Start: ['query()'] | 4 nodes found"
    echo ""
    echo "NODE query() [src=db.py loc=L4 community=login]"
    echo "EDGE query() --calls [EXTRACTED context=call]--> login() at=auth.py:L8"
    exit 0;;
esac
exit 1
`,
      { mode: 0o755 },
    );
  });
  afterEach(() => {
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });

  test("index builds a graph (via `graphify update`) and status counts nodes", async () => {
    const gf = new GraphifyProvider({ root: repo, env: env() });
    const reg = await gf.registerSource({ id: repo, path: repo });
    expect(reg.state).toBe("ready");
    expect(reg.itemCount).toBe(5);
    expect(fs.existsSync(path.join(repo, "graphify-out", "graph.json"))).toBe(true);
  });

  test("search reads file:line refs from real query output", async () => {
    const gf = new GraphifyProvider({ root: repo, env: env() });
    await gf.registerSource({ id: repo, path: repo });
    const hits = await gf.search("what calls db", { source: repo });
    expect(hits.map((h) => h.ref)).toEqual(["db.py:L4", "auth.py:L8"]);
  });

  test("missing graphify CLI degrades to PROVIDER_UNAVAILABLE", async () => {
    await expect(
      new GraphifyProvider({ root: repo, env: { PATH: os.tmpdir() } }).search("q"),
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });

  test("status skips parsing a huge graph.json (heap guard): size in detail, no itemCount", async () => {
    const outDir = path.join(repo, "graphify-out");
    fs.mkdirSync(outDir, { recursive: true });
    // 6MB of spaces — over the 5MB parse threshold, so the content is never
    // parsed (on real target repos graph.json can run to hundreds of MB).
    fs.writeFileSync(path.join(outDir, "graph.json"), Buffer.alloc(6 * 1024 * 1024, 0x20));
    const s = await new GraphifyProvider({ root: repo, env: env() }).status();
    expect(s.state).toBe("ready");
    expect(s.itemCount).toBeUndefined();
    expect(s.detail).toContain("node count skipped");
  });
});

describe("Sourcebot adapter (injected fetch, real v5 auth + shape)", () => {
  test("registerSource writes a local git connection to config.json", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-sb-"));
    const configPath = path.join(dir, "config.json");
    await new SourcebotProvider({ baseUrl: "http://localhost:3000", configPath }).registerSource({ id: "myrepo", path: "/abs/repo" });
    const written = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(written.connections.myrepo).toEqual({ type: "git", url: "file:///abs/repo" });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("search sends Bearer auth and maps the real v5 response to hits", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const fetchStub = (async (url: string, init: RequestInit) => {
      seen.push({ url: String(url), auth: (init.headers as Record<string, string>)?.Authorization ?? null });
      return new Response(
        JSON.stringify({ files: [{ fileName: { text: "a.ts" }, chunks: [{ content: "x", matchRanges: [{ start: { lineNumber: 3 } }] }] }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const sb = new SourcebotProvider({ baseUrl: "http://localhost:3000", apiKey: "sbk_test", fetch: fetchStub });
    const hits = await sb.search("foo");
    expect(seen[0].url).toBe("http://localhost:3000/api/search");
    expect(seen[0].auth).toBe("Bearer sbk_test");
    expect(hits).toEqual([{ ref: "a.ts:3", snippet: "x", kind: "file" }]);
  });

  test("401 (no API key) degrades to PROVIDER_UNAVAILABLE, not PROVIDER_ERROR", async () => {
    const fetchStub = (async () =>
      new Response(JSON.stringify({ errorCode: "NOT_AUTHENTICATED" }), { status: 401 })) as unknown as typeof fetch;
    await expect(
      new SourcebotProvider({ baseUrl: "http://localhost:3000", fetch: fetchStub }).search("q"),
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });

  test("unreachable server degrades to PROVIDER_UNAVAILABLE", async () => {
    const fetchStub = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await expect(
      new SourcebotProvider({ baseUrl: "http://localhost:3999", fetch: fetchStub }).search("q"),
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });

  test("registerSource without SOURCEBOT_CONFIG → PROVIDER_UNAVAILABLE", async () => {
    await expect(
      new SourcebotProvider({ baseUrl: "http://localhost:3000", env: {} }).registerSource({ id: "r", path: "/x" }),
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });
});

describe("GBrain adapter (fake gbrain shim)", () => {
  let binDir: string;
  let homeDir: string;
  function env(): NodeJS.ProcessEnv {
    return { PATH: `${binDir}:${process.env.PATH}`, HOME: homeDir };
  }
  function writeShim(body: string): void {
    fs.writeFileSync(path.join(binDir, "gbrain"), body, { mode: 0o755 });
  }
  beforeEach(() => {
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-gb-bin-"));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-gb-home-"));
  });
  afterEach(() => {
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  test("search parses hits (and sends no --source: gbrain search is global)", async () => {
    writeShim(`#!/usr/bin/env bash
if [ "$1" = "search" ]; then
  if printf '%s ' "$@" | grep -q -- "--source"; then echo "[0.0] ERR -- adapter sent phantom --source"; exit 0; fi
  echo "[0.88] src/x.ts -- match"; exit 0
fi
exit 1
`);
    const hits = await new GbrainProvider().search("where", { env: env(), consented: true });
    expect(hits).toEqual([{ ref: "src/x.ts", score: 0.88, snippet: "match", kind: "document" }]);
  });

  test("refresh runs the code-indexing pass (`sync --strategy code --full`)", async () => {
    // Real gbrain only indexes code when `sync --strategy code` runs; without it
    // code-def stays not_built. Pin that the adapter issues that pass.
    const marker = path.join(homeDir, "sync-calls.log");
    writeShim(`#!/usr/bin/env bash
if [ "$1" = "sync" ]; then printf '%s\\n' "$*" >> "${marker}"; exit 0; fi
if [ "$1" = "sources" ]; then echo '{"sources":[{"id":"code","local_path":"/r","page_count":1}]}'; exit 0; fi
exit 1
`);
    await new GbrainProvider().refresh({ id: "code" }, { env: env(), consented: true });
    const log = fs.readFileSync(marker, "utf-8");
    expect(log).toContain("--strategy code");
    expect(log).toContain("--full");
  });

  test("engine-down (pglite WASM) degrades to PROVIDER_UNAVAILABLE, not PROVIDER_ERROR", async () => {
    // Reproduces garrytan/gbrain#223: engine fails to init; must degrade cleanly.
    writeShim(`#!/usr/bin/env bash
echo "PGLite failed to initialize its WASM runtime." >&2
echo "  Original error: Aborted()." >&2
exit 1
`);
    await expect(new GbrainProvider().search("q", { env: env(), consented: true })).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
    });
  });

  test("missing CLI degrades to PROVIDER_UNAVAILABLE", async () => {
    await expect(
      new GbrainProvider().search("q", { env: { PATH: binDir, HOME: homeDir }, consented: true }),
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });
});

// ── R1: the repo-policy deny tier vetoes recorded consent ───────────────────
// Two consent stores must never disagree about whether code may leave a repo:
// gstack-gbrain-repo-policy (per-remote trust tiers) is the single authority.
describe("consent unification — deny tier wins (R1)", () => {
  function makeRepo(dir: string, url: string): string {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, timeout: 30_000 });
    git("init", "-q", ".");
    git("remote", "add", "origin", url);
    isolateGitRemote(repo, url);
    return repo;
  }
  const POLICY_BIN = path.join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy");
  const URL = "https://github.com/acme/veto-widget.git";

  test("recorded consent survives when no policy store exists", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-veto-"));
    try {
      const env = { ...process.env, GSTACK_HOME: home };
      const repo = makeRepo(home, URL);
      setProvider("gbrain", env);
      setConsent(repo, true, env);
      expect(hasConsent(repo, env)).toBe(true);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  test("deny tier vetoes recorded consent", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-veto-"));
    try {
      const env = { ...process.env, GSTACK_HOME: home };
      const repo = makeRepo(home, URL);
      setProvider("gbrain", env);
      setConsent(repo, true, env);
      execFileSync(POLICY_BIN, ["set", URL, "deny"], { env, encoding: "utf-8", timeout: 30_000 });
      expect(hasConsent(repo, env)).toBe(false);
      // Flipping the tier back restores the recorded consent — the veto is
      // live policy, not a destructive rewrite of the consent store.
      execFileSync(POLICY_BIN, ["set", URL, "read-write"], { env, encoding: "utf-8", timeout: 30_000 });
      expect(hasConsent(repo, env)).toBe(true);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  test("unreadable policy store fails closed (consent vetoed) for BOTH op classes", () => {
    if (!canRevokeReads()) return; // chmod is advisory here (win32, root, DAC-override containers)
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-veto-"));
    try {
      const env = { ...process.env, GSTACK_HOME: home };
      const repo = makeRepo(home, URL);
      setProvider("gbrain", env);
      setConsent(repo, true, env);
      execFileSync(POLICY_BIN, ["set", URL, "read-write"], { env, encoding: "utf-8", timeout: 30_000 });
      fs.chmodSync(path.join(home, "gbrain-repo-policy.json"), 0o000);
      try {
        expect(hasConsent(repo, env)).toBe(false);
        expect(hasConsent(repo, env, "read")).toBe(false);
      } finally {
        fs.chmodSync(path.join(home, "gbrain-repo-policy.json"), 0o600);
      }
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  // ── R2: read-only is a WRITE veto, not a total one ─────────────────────────
  // gstack-gbrain-sync semantics: "search allowed, page writes never". The
  // code-intelligence veto must match: index/register/refresh (write-class)
  // are refused on read-only; search (read-class) still works.
  test("read-only tier vetoes write-class consent but allows read-class (R2)", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-veto-"));
    try {
      const env = { ...process.env, GSTACK_HOME: home };
      const repo = makeRepo(home, URL);
      setProvider("gbrain", env);
      setConsent(repo, true, env);
      execFileSync(POLICY_BIN, ["set", URL, "read-only"], { env, encoding: "utf-8", timeout: 30_000 });
      // Default op class is write — a caller that doesn't say gets fail-closed.
      expect(hasConsent(repo, env)).toBe(false);
      expect(hasConsent(repo, env, "write")).toBe(false);
      // Read-class (search/export/status) survives read-only.
      expect(hasConsent(repo, env, "read")).toBe(true);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  test("deny beats consent for BOTH op classes", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-veto-"));
    try {
      const env = { ...process.env, GSTACK_HOME: home };
      const repo = makeRepo(home, URL);
      setProvider("gbrain", env);
      setConsent(repo, true, env);
      execFileSync(POLICY_BIN, ["set", URL, "deny"], { env, encoding: "utf-8", timeout: 30_000 });
      expect(hasConsent(repo, env, "write")).toBe(false);
      expect(hasConsent(repo, env, "read")).toBe(false);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});

// ── R2 at the CLI: `index` is write-class, so read-only refuses it ──────────
describe("read-only repo policy blocks write-class CLI index (R2)", () => {
  const CLI = path.join(import.meta.dir, "..", "bin", "gstack-code-intelligence");
  const POLICY_BIN = path.join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy");
  const URL = "https://github.com/acme/readonly-widget.git";

  test("index refuses on read-only even with recorded consent (gbrain provider)", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-ro-"));
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-ro-bin-"));
    try {
      // Shim shadows any real gbrain on PATH: even if a regression lets the
      // index proceed, this test can never touch a real brain.
      fs.writeFileSync(path.join(shimDir, "gbrain"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
      const env = { ...process.env, GSTACK_HOME: home, PATH: `${shimDir}:${process.env.PATH}` };
      const repo = path.join(home, "repo");
      fs.mkdirSync(repo, { recursive: true });
      execFileSync("git", ["init", "-q", "."], { cwd: repo });
      execFileSync("git", ["remote", "add", "origin", URL], { cwd: repo });
      isolateGitRemote(repo, URL);
      setProvider("gbrain", env);
      setConsent(repo, true, env);
      execFileSync(POLICY_BIN, ["set", URL, "read-only"], { env, encoding: "utf-8" });
      const res = spawnSync("bun", [CLI, "index", repo], {
        encoding: "utf-8",
        timeout: 30_000,
        env: env as Record<string, string>,
      });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("repo trust policy");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(shimDir, { recursive: true, force: true });
    }
  });
});

// ── receipt truthfulness: the tamper-evident ledger must never claim a consent
// that was never checked (red-team finding 1). Non-loopback Sourcebot only —
// loopback sends nothing off-machine and writes no receipt at all.
describe("Sourcebot egress receipts record the TRUE consent state", () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-sb-egress-"));
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  function ledgerLines(): Array<Record<string, unknown>> {
    const p = path.join(home, "security", "egress.jsonl");
    if (!fs.existsSync(p)) return [];
    return fs
      .readFileSync(p, "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  const okFetch = (async () =>
    new Response(JSON.stringify({ files: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;

  test("status probe: allowed without consent, receipt says consent=unchecked (never consented=true)", async () => {
    const sb = new SourcebotProvider({ baseUrl: "http://sb.example.com:3000", fetch: okFetch });
    const s = await sb.status(undefined, { env: { GSTACK_HOME: home } });
    expect(s.state).toBe("ready");
    const lines = ledgerLines();
    expect(lines.length).toBe(1);
    expect(lines[0].sink).toBe("sourcebot");
    expect(String(lines[0].consent)).toContain("consent=unchecked");
    expect(String(lines[0].consent)).not.toContain("consented=true");
    expect(String(lines[0].payload_class)).toContain("liveness-probe");
  });

  test("non-loopback search without consent is refused BEFORE any bytes leave (fail-closed)", async () => {
    let calls = 0;
    const spyFetch = (async () => {
      calls++;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const sb = new SourcebotProvider({ baseUrl: "http://sb.example.com:3000", fetch: spyFetch });
    await expect(sb.search("internalSecretFn", { env: { GSTACK_HOME: home } })).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONSENTED",
    });
    expect(calls).toBe(0); // the query never left the machine
    expect(ledgerLines()).toEqual([]); // nothing sent → nothing receipted
  });

  test("non-loopback refresh without consent → PROVIDER_NOT_CONSENTED (write-class)", async () => {
    const sb = new SourcebotProvider({ baseUrl: "http://sb.example.com:3000", fetch: okFetch });
    await expect(sb.refresh({ id: "r" }, { env: { GSTACK_HOME: home } })).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONSENTED",
    });
    expect(ledgerLines()).toEqual([]);
  });

  test("consented non-loopback search sends, and the receipt truthfully records consented=true", async () => {
    const sb = new SourcebotProvider({ baseUrl: "http://sb.example.com:3000", fetch: okFetch });
    const hits = await sb.search("foo", { consented: true, env: { GSTACK_HOME: home } });
    expect(hits).toEqual([]);
    const lines = ledgerLines();
    expect(lines.length).toBe(1);
    expect(String(lines[0].consent)).toContain("consented=true");
    expect(lines[0].payload_class).toBe("code-search-request");
  });

  test("loopback search stays consent-free and writes no receipt (no egress)", async () => {
    const sb = new SourcebotProvider({ baseUrl: "http://localhost:3000", fetch: okFetch });
    await sb.search("foo", { env: { GSTACK_HOME: home } });
    expect(ledgerLines()).toEqual([]);
  });
});

// ── GBrain consent + receipts: gbrain federates into a possibly-remote
// DATABASE_URL and (unlike Sourcebot) has no cheap loopback check — the URL is
// resolved inside the gbrain CLI's own config — so EVERY content-bearing send
// is consent-gated and receipted: search's query text and the export request
// included, not just register/refresh/add.
describe("GBrain search/export consent gate + egress receipts", () => {
  let binDir: string;
  let home: string;
  let marker: string;
  function env(): NodeJS.ProcessEnv {
    return { PATH: `${binDir}:${process.env.PATH}`, HOME: home, GSTACK_HOME: home };
  }
  function ledgerLines(): Array<Record<string, unknown>> {
    const p = path.join(home, "security", "egress.jsonl");
    if (!fs.existsSync(p)) return [];
    return fs
      .readFileSync(p, "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }
  beforeEach(() => {
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-gb-egress-bin-"));
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-gb-egress-home-"));
    marker = path.join(home, "gbrain-invocations.log");
    // Shim logs every invocation, so "refused BEFORE the subprocess runs" is
    // provable: an unconsented op must leave the marker file nonexistent.
    fs.writeFileSync(
      path.join(binDir, "gbrain"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${marker}"
if [ "$1" = "search" ]; then echo "[0.88] src/x.ts -- match"; exit 0; fi
if [ "$1" = "export" ]; then echo "exported-brain-body"; exit 0; fi
exit 1
`,
      { mode: 0o755 },
    );
  });
  afterEach(() => {
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  test("unconsented search is refused BEFORE the subprocess runs (fail-closed) and writes no receipt", async () => {
    await expect(new GbrainProvider().search("internalSecretFn", { env: env() })).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONSENTED",
    });
    expect(fs.existsSync(marker)).toBe(false); // the query never left the machine
    expect(ledgerLines()).toEqual([]); // nothing sent → nothing receipted
  });

  test("consented search sends, and the receipt truthfully records consented=true + the query hash", async () => {
    const hits = await new GbrainProvider().search("where is auth", { env: env(), consented: true });
    expect(hits).toEqual([{ ref: "src/x.ts", score: 0.88, snippet: "match", kind: "document" }]);
    const lines = ledgerLines();
    expect(lines.length).toBe(1);
    expect(lines[0].sink).toBe("gbrain");
    expect(String(lines[0].consent)).toContain("consented=true");
    expect(String(lines[0].payload_class)).toContain("code-search-query");
    expect(lines[0].sha256).toBe(sha256Hex("where is auth"));
    expect(lines[0].bytes).toBe(Buffer.byteLength("where is auth"));
  });

  test("unconsented export is refused (no loopback exemption exists for gbrain) and writes no receipt", async () => {
    await expect(new GbrainProvider().export({ id: "code" }, { env: env() })).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONSENTED",
    });
    expect(fs.existsSync(marker)).toBe(false);
    expect(ledgerLines()).toEqual([]);
  });

  test("consented export sends and writes a truthful receipt", async () => {
    const body = await new GbrainProvider().export({ id: "code" }, { env: env(), consented: true });
    expect(body).toContain("exported-brain-body");
    const lines = ledgerLines();
    expect(lines.length).toBe(1);
    expect(lines[0].sink).toBe("gbrain");
    expect(String(lines[0].consent)).toContain("consented=true");
    expect(String(lines[0].payload_class)).toContain("brain-export-request");
  });
});

// ── the CLI names WHY a gbrain search is refused (missing consent vs a deny
// repo trust policy) instead of surfacing a generic provider error, and the
// refusal happens before any subprocess spawn or receipt.
describe("CLI search consent gate (gbrain provider, honest refusal message)", () => {
  const CLI = path.join(import.meta.dir, "..", "bin", "gstack-code-intelligence");
  const POLICY_BIN = path.join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy");
  const URL = "https://github.com/acme/search-widget.git";
  let home: string;
  let shimDir: string;
  let marker: string;
  let repo: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-cli-search-"));
    shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-cli-search-bin-"));
    marker = path.join(home, "gbrain-invocations.log");
    fs.writeFileSync(
      path.join(shimDir, "gbrain"),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${marker}"\necho "[0.90] slug -- hit"; exit 0\n`,
      { mode: 0o755 },
    );
    repo = path.join(home, "repo");
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", "."], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", URL], { cwd: repo });
    isolateGitRemote(repo, URL);
    env = { ...process.env, GSTACK_HOME: home, PATH: `${shimDir}:${process.env.PATH}` };
    setProvider("gbrain", env);
    setRoot("gbrain", repo, env);
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(shimDir, { recursive: true, force: true });
  });

  function runSearch(cwd?: string) {
    return spawnSync("bun", [CLI, "search", "internalSecretFn"], {
      cwd,
      encoding: "utf-8",
      timeout: 30_000,
      env: env as Record<string, string>,
    });
  }

  test("no answer for this repository → search runs, and only the first one names the provider and the way out", () => {
    const first = runSearch(repo);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("slug");
    expect(first.stderr.trim().split("\n")).toHaveLength(1);
    expect(first.stderr).toContain("GBrain gets code from");
    expect(first.stderr).toContain(`gstack-code-intelligence consent ${fs.realpathSync(repo)} no`);
    expect(first.stdout + first.stderr).not.toContain("?");
    expect(runSearch(repo).stderr).toBe("");
    const receipt = fs.readFileSync(path.join(home, "security", "egress.jsonl"), "utf-8");
    expect(receipt).toContain("consented=true");
  });

  test("a repository marked no → refused; nothing spawned, nothing receipted, from either side of the search", () => {
    const elsewhere = path.join(home, "elsewhere");
    fs.mkdirSync(elsewhere);
    setConsent(repo, false, env);
    const indexed = runSearch(elsewhere);
    setConsent(repo, true, env);
    setConsent(elsewhere, false, env);
    const typedIn = runSearch(elsewhere);
    for (const res of [indexed, typedIn]) {
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('you marked this repository "no"');
    }
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(path.join(home, "security", "egress.jsonl"))).toBe(false);
  });

  test("index: a repository marked no is refused; an unanswered one is indexed after the one-line notice", () => {
    const index = () => spawnSync("bun", [CLI, "index", repo], { encoding: "utf-8", timeout: 30_000, env: env as Record<string, string> });
    setConsent(repo, false, env);
    const refused = index();
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('you marked this repository "no"');
    expect(fs.existsSync(marker)).toBe(false);
    fs.writeFileSync(path.join(home, "code-intelligence.json"), JSON.stringify({ provider: "gbrain" }));
    expect(index().stderr).toContain("GBrain gets code from");
    expect(fs.existsSync(marker)).toBe(true);
  });

  test("deny repo trust policy → refused with the trust-policy explanation even with recorded consent", () => {
    setConsent(repo, true, env);
    execFileSync(POLICY_BIN, ["set", URL, "deny"], { env, encoding: "utf-8" });
    const res = runSearch();
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("repo trust policy");
    expect(fs.existsSync(marker)).toBe(false);
  });

  test("recorded consent + no deny → search runs against the provider", () => {
    setConsent(repo, true, env);
    const res = runSearch();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("slug");
    expect(fs.existsSync(marker)).toBe(true);
  });
});

// ── consent CLI polarity — a recorded "no" must persist DENIED, never granted ─
describe("consent CLI requires an explicit yes|no (never defaults to granted)", () => {
  const CLI = path.join(import.meta.dir, "..", "bin", "gstack-code-intelligence");
  let home: string;
  let repo: string;
  let env: NodeJS.ProcessEnv;

  function runConsent(...args: string[]) {
    const res = spawnSync("bun", [CLI, "consent", ...args], {
      encoding: "utf-8",
      timeout: 30_000,
      env: env as Record<string, string>,
    });
    return { status: res.status ?? -1, stdout: res.stdout || "", stderr: res.stderr || "" };
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-consent-home-"));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "ci-consent-repo-"));
    env = { ...process.env, GSTACK_HOME: home };
    setProvider("gbrain", env);
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });

  test("consent <repo> no records FALSE, and the deny-check honors it", () => {
    const r = runConsent(repo, "no");
    expect(r.status).toBe(0);
    expect(readSelection(env).consents[path.resolve(repo)]).toBe(false);
    expect(hasConsent(repo, env)).toBe(false);
  });

  test("consent <repo> yes records true; a later no overrides it", () => {
    expect(runConsent(repo, "yes").status).toBe(0);
    expect(hasConsent(repo, env)).toBe(true);
    expect(runConsent(repo, "no").status).toBe(0);
    expect(readSelection(env).consents[path.resolve(repo)]).toBe(false);
    expect(hasConsent(repo, env)).toBe(false);
  });

  test("true/false are accepted as aliases", () => {
    expect(runConsent(repo, "false").status).toBe(0);
    expect(readSelection(env).consents[path.resolve(repo)]).toBe(false);
    expect(runConsent(repo, "true").status).toBe(0);
    expect(readSelection(env).consents[path.resolve(repo)]).toBe(true);
  });

  test("missing value exits nonzero and records NOTHING (never defaults to yes)", () => {
    const r = runConsent(repo);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("yes|no");
    expect(readSelection(env).consents).toEqual({});
  });

  test("garbage value exits nonzero and records NOTHING", () => {
    const r = runConsent(repo, "maybe");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("yes|no");
    expect(readSelection(env).consents).toEqual({});
  });
});

// ── GBrain document ops (add/delete/export) — behavioral pins over the same
// fake-gbrain shim harness. add() must pipe the body to `put <slug>` on stdin
// and receipt the body's sha256 BEFORE the send; delete() must survive a
// confirmation prompt via the stdin-EOF guard; export() must return the CLI's
// stdout verbatim; and each must degrade to PROVIDER_UNAVAILABLE (not a hard
// error) when the CLI is absent.
describe("GBrain document ops (add/delete/export) via fake gbrain shim", () => {
  let binDir: string;
  let home: string;
  let argvLog: string;
  let stdinLog: string;
  function env(): NodeJS.ProcessEnv {
    return { PATH: `${binDir}:${process.env.PATH}`, HOME: home, GSTACK_HOME: home };
  }
  function ledgerLines(): Array<Record<string, unknown>> {
    const p = path.join(home, "security", "egress.jsonl");
    if (!fs.existsSync(p)) return [];
    return fs
      .readFileSync(p, "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }
  beforeEach(() => {
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-gb-docops-bin-"));
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-gb-docops-home-"));
    argvLog = path.join(home, "gbrain-argv.log");
    stdinLog = path.join(home, "gbrain-stdin.log");
    // Shim logs every argv (so "refused BEFORE the subprocess" is provable),
    // captures put's stdin byte-for-byte, and blocks delete on a confirmation
    // read the way a real prompt would — the adapter's stdin-EOF guard is the
    // only thing keeping that from hanging until the op timeout.
    fs.writeFileSync(
      path.join(binDir, "gbrain"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${argvLog}"
case "$1" in
  sources) echo '{"sources":[]}'; exit 0;;
  put) cat > "${stdinLog}"; echo "stored $2"; exit 0;;
  delete) read -r _confirm; echo "deleted $2"; exit 0;;
  export) printf 'line-one\\nline-two\\n'; exit 0;;
esac
exit 1
`,
      { mode: 0o755 },
    );
  });
  afterEach(() => {
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  test("add() pipes the document body to `put <slug>` on stdin and receipts the body's sha256", async () => {
    const body = "# curated memory\nthe exact body bytes\n";
    const s = await new GbrainProvider().add({ slug: "my-doc", body }, { env: env(), consented: true });
    expect(s).toEqual({ id: "my-doc", state: "ready" });
    expect(fs.readFileSync(argvLog, "utf-8").trim().split("\n").at(-1)).toBe("put my-doc --source default");
    // The body reached gbrain via stdin, byte-for-byte (not argv, not a temp file).
    expect(fs.readFileSync(stdinLog, "utf-8")).toBe(body);
    const lines = ledgerLines();
    expect(lines.length).toBe(1);
    expect(lines[0].sink).toBe("gbrain");
    expect(String(lines[0].payload_class)).toContain("document-body");
    expect(String(lines[0].consent)).toContain("consented=true");
    expect(lines[0].sha256).toBe(sha256Hex(body));
    expect(lines[0].bytes).toBe(Buffer.byteLength(body));
  });

  test("add() asserts consent: unconsented add is refused BEFORE the subprocess runs, no receipt", async () => {
    await expect(new GbrainProvider().add({ slug: "s", body: "secret body" }, { env: env() })).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONSENTED",
    });
    expect(fs.existsSync(argvLog)).toBe(false); // the body never left the machine
    expect(ledgerLines()).toEqual([]);
  });

  test("delete() survives a confirmation prompt via the stdin-EOF guard (never hangs)", async () => {
    // Shim blocks on `read` — with the adapter's input:"" the read gets EOF
    // instantly. A regression to inherited/open stdin fails here at the 5s
    // op timeout (PROVIDER_TIMEOUT) instead of returning state=absent.
    const s = await new GbrainProvider().delete("stale-doc", { env: env(), timeout: 5_000 });
    expect(s).toEqual({ id: "stale-doc", state: "absent" });
    expect(fs.readFileSync(argvLog, "utf-8").trim()).toBe("delete stale-doc --source-id default");
  });

  test("export() returns the CLI's stdout verbatim (multi-line, unparsed)", async () => {
    const body = await new GbrainProvider().export({ id: "code" }, { env: env(), consented: true });
    expect(body).toBe("line-one\nline-two\n");
    expect(fs.readFileSync(argvLog, "utf-8").trim()).toBe("export");
  });

  test("add/delete/export each degrade to PROVIDER_UNAVAILABLE when the CLI is absent", async () => {
    const missing = { PATH: os.tmpdir(), HOME: home, GSTACK_HOME: home };
    const g = new GbrainProvider();
    await expect(g.add({ slug: "s", body: "b" }, { env: missing, consented: true })).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
    });
    await expect(g.delete("s", { env: missing })).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    await expect(g.export({ id: "code" }, { env: missing, consented: true })).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
    });
  });
});

// ── CLI rendering surfaces: options / status / suggest --json ───────────────
// The human/agent-facing renderers had zero reach: pin that `options` lists
// the three providers with availability rows (GBrain first), `status` renders
// the persisted selection + per-provider availability, and `suggest --json`
// emits the machine-readable offer/reason contract.
describe("CLI rendering (options / status / suggest --json)", () => {
  const CLI = path.join(import.meta.dir, "..", "bin", "gstack-code-intelligence");
  let home: string;
  let shimDir: string;
  let env: NodeJS.ProcessEnv;

  function runCli(...args: string[]) {
    return spawnSync("bun", [CLI, ...args], {
      encoding: "utf-8",
      timeout: 30_000,
      env: env as Record<string, string>,
    });
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-cli-render-"));
    shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-cli-render-bin-"));
    // Fake gbrain satisfies the FULL localEngineStatus probe chain (--version
    // resolution + `sources list --json` liveness) so the GBrain row is
    // deterministically available; config.json lives in the temp GBRAIN_HOME
    // so the operator's real ~/.gbrain is never read.
    fs.writeFileSync(
      path.join(shimDir, "gbrain"),
      `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "gbrain 0.42.0"; exit 0; fi
if [ "$1" = "sources" ]; then echo '{"sources":[]}'; exit 0; fi
exit 1
`,
      { mode: 0o755 },
    );
    const gbrainHome = path.join(home, ".gbrain");
    fs.mkdirSync(gbrainHome, { recursive: true });
    fs.writeFileSync(path.join(gbrainHome, "config.json"), JSON.stringify({ engine: "pglite" }));
    env = {
      ...process.env,
      GSTACK_HOME: home,
      HOME: home,
      // #2521: GBRAIN_HOME is the PARENT of .gbrain per gbrain's configDir()
      // contract — pointing it at `home` resolves to home/.gbrain/config.json.
      GBRAIN_HOME: home,
      PATH: `${shimDir}:${process.env.PATH}`,
      // Dead loopback port → the Sourcebot probe fails fast + deterministically
      // (connection refused) instead of poking whatever operator dev server
      // happens to sit on localhost:3000.
      SOURCEBOT_URL: "http://127.0.0.1:1",
    };
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(shimDir, { recursive: true, force: true });
  });

  function makeRepoWithFiles(count: number): string {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ci-cli-suggest-"));
    Bun.spawnSync(["git", "init", "-q", repo], { timeout: 30_000 });
    for (let i = 0; i < count; i++) fs.writeFileSync(path.join(repo, `f${i}.ts`), "x\n");
    Bun.spawnSync(["git", "-C", repo, "add", "-A"], { timeout: 30_000 });
    return repo;
  }

  test("options lists the three providers with availability rows, GBrain first", () => {
    const res = runCli("options");
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Code-intelligence providers");
    // GBrain row: recommended marker + deterministically available via the shim.
    expect(res.stdout).toMatch(/\* GBrain\s+\[available\]/);
    expect(res.stdout).toContain("gbrain engine: ok");
    // Sourcebot row: dead loopback port → not available, probe detail rendered.
    expect(res.stdout).toMatch(/Sourcebot\s+\[not available\]/);
    expect(res.stdout).toContain("unreachable at http://127.0.0.1:1");
    // Graphify row renders an availability mark either way (the operator
    // machine may or may not have graphify installed).
    expect(res.stdout).toMatch(/Graphify\s+\[(available|not available)\]/);
    // Rows come out in recommendation order (GBrain → Sourcebot → Graphify).
    const at = ["GBrain", "Sourcebot", "Graphify"].map((s) => res.stdout.indexOf(s));
    expect(at[0]).toBeGreaterThan(-1);
    expect(at[0]).toBeLessThan(at[1]);
    expect(at[1]).toBeLessThan(at[2]);
    expect(res.stdout).toContain("select <provider>");
  });

  test("status renders the provider-OFF selection and per-provider availability", () => {
    const res = runCli("status");
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("selected: none (grep / file-only fallback)");
    expect(res.stdout).toContain("GBrain: available (gbrain engine: ok)");
    expect(res.stdout).toContain("Sourcebot: unavailable (unreachable at http://127.0.0.1:1)");
    expect(res.stdout).toMatch(/Graphify: (available|unavailable)/);
  });

  test("status renders a persisted selection", () => {
    setProvider("gbrain", env);
    const res = runCli("status");
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("selected: gbrain");
  });

  test("suggest --json: small repo → machine-readable offer:false / reason:small-repo", () => {
    const repo = makeRepoWithFiles(3);
    try {
      const res = runCli("suggest", repo, "--json");
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
      expect(parsed).toEqual({
        offer: false,
        reason: "small-repo",
        fileCount: 3,
        threshold: LARGE_REPO_FILE_THRESHOLD,
        repoPath: repo,
      });
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("suggest --json: large repo → offer:true with self-contained provider options", () => {
    const repo = makeRepoWithFiles(LARGE_REPO_FILE_THRESHOLD);
    try {
      const res = runCli("suggest", repo, "--json");
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout) as {
        offer: boolean;
        reason: string;
        fileCount: number;
        options: Array<{ id: string; label: string; reason: string; local: boolean; available: boolean; detail: string }>;
      };
      expect(parsed.offer).toBe(true);
      expect(parsed.reason).toBe("large-repo");
      expect(parsed.fileCount).toBe(LARGE_REPO_FILE_THRESHOLD);
      // The offer is self-contained: every provider option carries the fields
      // an agent needs to render the question without a second CLI call.
      expect(parsed.options.map((o) => o.id)).toEqual(["gbrain", "sourcebot", "graphify"]);
      for (const o of parsed.options) {
        expect(typeof o.label).toBe("string");
        expect(typeof o.reason).toBe("string");
        expect(typeof o.local).toBe("boolean");
        expect(typeof o.available).toBe("boolean");
        expect(typeof o.detail).toBe("string");
      }
      const gbrain = parsed.options[0];
      expect(gbrain.label).toBe("GBrain");
      expect(gbrain.local).toBe(false);
      expect(gbrain.available).toBe(true);
      expect(gbrain.detail).toContain("gbrain engine:");
      const sourcebot = parsed.options[1];
      expect(sourcebot.local).toBe(true); // loopback SOURCEBOT_URL
      expect(sourcebot.available).toBe(false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

// ── picker probes: concurrent, short-timeout, never a 30s CLI stall ─────────
describe("detectAvailable probes fast even when Sourcebot is a dead non-loopback host", () => {
  test("rows come back in recommendation order, well under the old 30s stall", async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-pick-bin-"));
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-pick-home-"));
    // localEngineStatus writes its probe cache via process.env.GSTACK_HOME —
    // point it at the temp home for the duration so nothing touches ~/.gstack.
    const prevGstackHome = process.env.GSTACK_HOME;
    process.env.GSTACK_HOME = homeDir;
    try {
      // PATH-scoped fake gbrain; graphify deliberately absent from that PATH.
      fs.writeFileSync(
        path.join(binDir, "gbrain"),
        `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "gbrain 0.42.0"; exit 0; fi
if [ "$1" = "sources" ]; then echo '{"sources":[]}'; exit 0; fi
exit 1
`,
        { mode: 0o755 },
      );
      const env: NodeJS.ProcessEnv = { PATH: binDir, HOME: homeDir, GSTACK_HOME: homeDir };
      // A hanging fetch that only settles on abort — the 3s probe cap must cut
      // it off; with the adapters' 30s default this test would blow its budget.
      const hangingFetch = ((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        })) as unknown as typeof fetch;
      const t0 = Date.now();
      const rows = await detectAvailable({
        env,
        sourcebot: { baseUrl: "http://sb.internal.example:3000", fetch: hangingFetch },
      });
      expect(Date.now() - t0).toBeLessThan(5_000);
      expect(rows.map((r) => r.id)).toEqual(["gbrain", "sourcebot", "graphify"]);
      const gbrain = rows.find((r) => r.id === "gbrain")!;
      expect(gbrain.detail).toContain("gbrain engine:");
      const sourcebot = rows.find((r) => r.id === "sourcebot")!;
      expect(sourcebot.available).toBe(false);
      const graphify = rows.find((r) => r.id === "graphify")!;
      expect(graphify.available).toBe(false); // not on the scoped PATH
      expect(graphify.detail).toContain("not installed");
    } finally {
      if (prevGstackHome === undefined) delete process.env.GSTACK_HOME;
      else process.env.GSTACK_HOME = prevGstackHome;
      fs.rmSync(binDir, { recursive: true, force: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  }, 20_000);
});
