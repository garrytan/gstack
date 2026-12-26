/**
 * Pre-push hook tests (T9). Builds a throwaway local "remote" + working repo,
 * drives the hook with realistic stdin ref-lines, and checks: HIGH blocks,
 * MEDIUM warns (non-blocking), correct remote..local diff direction, new-branch
 * zero-SHA handling, branch-delete skip, escape valve, and hook chaining.
 *
 * We invoke bin/gstack-redact-prepush directly with the git pre-push stdin
 * protocol rather than going through `git push`, which keeps the test fast and
 * deterministic while exercising the exact code path git would.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { gitEnv } from "./helpers/git-env";

const PREPUSH = path.resolve(import.meta.dir, "..", "bin", "gstack-redact-prepush");
const REDACT = path.resolve(import.meta.dir, "..", "bin", "gstack-redact");

let repo: string;
let stateHome: string;

function git(args: string[], cwd = repo): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30_000, env: gitEnv() });
  return r.stdout?.trim() ?? "";
}

function commit(file: string, content: string, msg: string): string {
  fs.writeFileSync(path.join(repo, file), content);
  git(["add", file]);
  git(["commit", "-q", "-m", msg]);
  return git(["rev-parse", "HEAD"]);
}

function runHook(
  stdinLines: string,
  env: Record<string, string> = {},
): { code: number; stderr: string } {
  const r = spawnSync("bun", [PREPUSH], {
    cwd: repo,
    input: Buffer.from(stdinLines),
    encoding: "utf8",
    env: gitEnv(env),
    timeout: 30_000,
  });
  return { code: r.status ?? 0, stderr: r.stderr ?? "" };
}

/**
 * Env override that puts `binDir` first on the search path, for tests that
 * shadow a real binary with a stub.
 *
 * Two portability details, both of which a hardcoded `PATH: "dir:" + ...`
 * gets wrong (mirrors `prependPath` in test/gstack-brain-context-load.test.ts):
 *   - The separator is `;` on Windows, not `:`. Using the literal produces one
 *     unparseable entry, so the stub is never found and the REAL binary runs —
 *     a test that silently passes through rather than failing loudly.
 *   - Windows env keys are case-insensitive and commonly spelled `Path`. Adding
 *     a second `PATH` key alongside an inherited `Path` leaves which one wins up
 *     to the spawn implementation, so reuse whichever key already exists.
 */
function prependPath(binDir: string): Record<string, string> {
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") || "PATH";
  return { [pathKey]: `${binDir}${path.delimiter}${process.env[pathKey] || ""}` };
}

const ZERO = "0000000000000000000000000000000000000000";

// Assembled at runtime so the LITERAL never appears in a pushed diff — the
// repo's own pre-push scanner (correctly) blocks live-format AWS key shapes,
// and the placeholder-suppressed docs key would defeat these detection tests.
const FAKE_AWS_KEY = ['AKIA', '1234567890ABCDEF'].join('');
const FAKE_PAT = ["ghp", "Zq8Lm2Xv7Nc4Rt9Wy1Kp6Hd3Fs5Gb0Jx8Ue2"].join("_");
const utf16 = (text: string, bigEndian = false) => { const le = Buffer.from(`\uFEFF${text}`, "utf16le"); return bigEndian ? le.swap16() : le; };

function commitFiles(files: Record<string, string | Buffer>, msg: string): string {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), content);
  }
  git(["add", "-A"]);
  git(["commit", "-q", "-m", msg]);
  return git(["rev-parse", "HEAD"]);
}


beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "prepush-"));
  stateHome = fs.mkdtempSync(path.join(os.tmpdir(), "prepush-state-"));
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "t@example.com"]);
  git(["config", "user.name", "T"]);
  commit("README.md", "hello\n", "init");
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(stateHome, { recursive: true, force: true });
});

describe("pre-push hook gating", () => {
  test("a secret in a pushed commit message blocks and names the commit, an older pushed one does not, and private data warns", () => {
    const google = "AIza" + "Sy1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8".slice(0, 35);
    for (const [message, value, rule, line] of [[`Use ${FAKE_AWS_KEY}`, FAKE_AWS_KEY, "aws.access_key", 1], [`Load the map\n\nkey ${google}`, google, "google.api_key", 3]] as const) {
      const base = git(["rev-parse", "HEAD"]);
      const head = commit("note.txt", `${rule}\n`, message);
      const { code, stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
      expect(code).toBe(1);
      expect(stderr).toContain(`a commit message holds a secret: ${head.slice(0, 12)} line ${line} (${rule})`);
      expect(stderr).toContain("git commit --amend");
      expect(stderr.includes(value)).toBe(false);
      expect(runHook(`refs/heads/new ${head} refs/heads/new ${ZERO}\n`).code).toBe(1);
    }
    const pushed = git(["rev-parse", "HEAD"]);
    const [seen, fresh] = ["seen.git", "fresh.git"].map((name) => path.join(stateHome, name));
    for (const dir of [seen, fresh]) git(["init", "-q", "--bare", dir!]);
    git(["remote", "add", "origin", seen!]);
    git(["push", "-q", "origin", "HEAD:refs/heads/main"]);
    const toUrl = (url: string) => spawnSync("bun", [PREPUSH, "origin", url], { cwd: repo, input: `refs/heads/new ${pushed} refs/heads/new ${ZERO}\n`, encoding: "utf8", env: gitEnv(), timeout: 30_000 });
    expect(toUrl(seen!).status).toBe(0);
    git(["remote", "set-url", "origin", fresh!]);
    const moved = toUrl(fresh!);
    expect(moved.status).toBe(1);
    expect(moved.stderr).toContain("run git fetch and try again");
    const next = commit("note.txt", "clean\n", "Rebuild 5272-5273-5274");
    const after = runHook(`refs/heads/main ${next} refs/heads/main ${pushed}\n`);
    expect(after.code, after.stderr).toBe(0);
    expect(after.stderr).toContain(`a commit message may hold private data: ${next.slice(0, 12)} line 1 (pii.phone.e164)`);
  });

  test("HIGH credential in pushed diff blocks (exit 1)", () => {
    const base = git(["rev-parse", "HEAD"]);
    const head = commit("config.txt", "key " + FAKE_AWS_KEY + "\n", "add key");
    const { code, stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
    expect(code).toBe(1);
    expect(stderr).toContain("BLOCKED");
    expect(stderr).toContain("aws.access_key");
  });

  test("clean diff passes (exit 0)", () => {
    const base = git(["rev-parse", "HEAD"]);
    const head = commit("doc.md", "just documentation\n", "add doc");
    const { code } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
    expect(code).toBe(0);
  });

  test("MEDIUM warns but does not block", () => {
    const base = git(["rev-parse", "HEAD"]);
    const head = commit("notes.md", "contact bob@corp.io\n", "add note");
    const { code, stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
    expect(code).toBe(0);
    expect(stderr).toContain("MEDIUM");
  });
});

// Value: protects=pushed files git quotes or tab-ends in the diff header keep their names; fails_when=the hook reports them as an unknown file or a tab-ended name; why_new=GST-3528 had no test; seam=hook on a real repo; no_claim=path-scoped exemptions beyond the file name
describe("a file git quotes or tab-ends in the diff header keeps its name (GST-3528)", () => {
  test("a Rust key in src/clé.rs and src/my file.rs is reported under each file's name", () => {
    const secret = ["sk-live-FAKE-", "Qx9vL2mZ", "p8Rt4Kw7", "Yn3Bh2Jd"].join("");
    const base = git(["rev-parse", "HEAD"]);
    const head = commitFiles({ "src/clé.rs": 'fn c() {\n    let token = "' + secret + '";\n}\n', "src/my file.rs": 'fn d() {\n    let token = "' + secret + '";\n}\n' }, "add keys");
    const { stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
    expect(stderr).toContain("env.kv.rust  src/clé.rs:2");
    expect(stderr).toContain("env.kv.rust  src/my file.rs:2");
    expect(stderr).not.toContain("(unknown file)");
  });

  test("a quoted .ts file still gets the no-path warning main gave it", () => {
    const secret = ["sk-live-FAKE-", "Qx9vL2mZ", "p8Rt4Kw7", "Yn3Bh2Jd"].join("");
    const base = git(["rev-parse", "HEAD"]);
    const head = commitFiles({ "src/clé.ts": 'const token = "' + secret + '";\n' }, "add key");
    const { stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
    expect(stderr).toContain("env.kv.rust  src/clé.ts:1");
  });
});

// #2856: a 4-part release version is shaped like a public IPv4 address.
// Assembled at runtime so this file's own pushed diff carries no IP-shaped
// literal for the repo's pre-push scan to warn about.
const RELEASE = ["1", "84", "1", "0"].join(".");
const PUBLIC_IP = ["8", "8", "8", "8"].join(".");

describe("pushed diffs larger than the engine cap are scanned in chunks (#2915)", () => {
  const commitLarge = (tail: string): { base: string; head: string } => {
    const base = git(["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(repo, "large-a.txt"), "clean-a ".repeat(90_000));
    fs.writeFileSync(path.join(repo, "large-b.txt"), "clean-b ".repeat(90_000) + tail);
    git(["add", "large-a.txt", "large-b.txt"]);
    git(["commit", "-q", "-m", "large diff"]);
    return { base, head: git(["rev-parse", "HEAD"]) };
  };

  test("a clean two-file diff over the cap passes without input_too_large", () => {
    const { base, head } = commitLarge("");
    const { code, stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
    expect(code).toBe(0);
    expect(stderr).not.toContain("engine.input_too_large");
  });

  test("a credential in a later file's chunk still blocks", () => {
    const { base, head } = commitLarge("\n" + FAKE_AWS_KEY + "\n");
    const { code, stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
    expect(code).toBe(1);
    expect(stderr).toContain("aws.access_key");
    expect(stderr).not.toContain("engine.input_too_large");
  });
});

describe("release version exemption (#2856)", () => {
  const mediums = (stderr: string): number => Number(/(\d+) MEDIUM finding/.exec(stderr)?.[1] ?? 0);
  const commitAll = (files: Record<string, string>, msg: string): string => {
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), content);
      git(["add", file]);
    }
    git(["commit", "-q", "-m", msg]);
    return git(["rev-parse", "HEAD"]);
  };

  test("exempts only the VERSION file and the CHANGELOG release heading, not the same address elsewhere", () => {
    const base = git(["rev-parse", "HEAD"]);
    const head = commitAll({
      "VERSION": `${RELEASE}\n`,
      "CHANGELOG.md": `## [${RELEASE}] - 2026-10-01\n\n- Fixes.\n`,
      "docs/links.md": `Admin console: http://${RELEASE}/admin\n`,
      "deploy/net.conf": `server = ${RELEASE}\n`,
    }, "release");
    const { code, stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
    expect(code).toBe(0);
    expect(mediums(stderr)).toBe(2);
  });

  test("a version-only release push raises nothing, even with diff.noprefix set", () => {
    git(["config", "diff.noprefix", "true"]);
    const base = git(["rev-parse", "HEAD"]);
    const head = commitAll({ "VERSION": `${RELEASE}\n`, "CHANGELOG.md": `## [${RELEASE}] - 2026-10-01\n` }, "bump");
    const { stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
    expect(stderr).not.toContain("MEDIUM");
  });

  test("a real public IP next to the word version is still flagged", () => {
    const base = git(["rev-parse", "HEAD"]);
    const head = commitAll({
      "CHANGELOG.md": `## [${RELEASE}] - 2026-10-01 mirror ${PUBLIC_IP}\n- The version endpoint moved to ${PUBLIC_IP}.\n`,
      "config/version.txt": `${RELEASE}\n`,
      "VERSION": `${RELEASE}\nupstream ${PUBLIC_IP}\n`,
    }, "not a release artifact");
    const { stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
    // heading tail + changelog body + config/version.txt + both VERSION lines
    // (a two-line VERSION is not a whole-file version).
    expect(mediums(stderr)).toBe(5);
  });
});

describe("committed allowlist (.gstack-redact-allowlist)", () => {
  const HOOK_ALLOWLIST = ".gstack-redact-allowlist";
  const pushOf = (base: string, head: string) => `refs/heads/main ${head} refs/heads/main ${base}\n`;
  const commitAllowlist = (content: string): string => {
    return commit(HOOK_ALLOWLIST, content, "allowlist");
  };
  const DEV_URL = ["postgres://", "app:devpass", "@db:5432"].join("");

  test("an exact committed span passes and the suppression is listed", () => {
    const base = git(["rev-parse", "HEAD"]);
    commit("config.txt", "key " + FAKE_AWS_KEY + "\n", "add key");
    const head = commitAllowlist("# docs sample key\n" + FAKE_AWS_KEY + "\n");
    const { code, stderr } = runHook(pushOf(base, head));
    expect(code).toBe(0);
    expect(stderr).not.toContain("BLOCKED");
    expect(stderr).toContain(".gstack-redact-allowlist (1 entry) suppressed 2 finding(s) in this push:");
    expect(stderr).toContain("HIGH  aws.access_key  config.txt:1");
    expect(stderr).toContain("HIGH  aws.access_key  .gstack-redact-allowlist:2");
  });

  test("a different credential still blocks next to an allowlisted one", () => {
    const base = git(["rev-parse", "HEAD"]);
    const otherKey = ["AKIA", "FEDCBA0987654321"].join("");
    commit("config.txt", "ok " + FAKE_AWS_KEY + "\nleak " + otherKey + "\n", "one benign one real");
    const head = commitAllowlist(FAKE_AWS_KEY + "\n");
    const { code, stderr } = runHook(pushOf(base, head));
    expect(code).toBe(1);
    expect(stderr).toContain("BLOCKED");
    expect(stderr).toContain("suppressed 2 finding(s)");
    const blocked = stderr.slice(stderr.indexOf("BLOCKED"));
    expect(blocked.match(/HIGH {2}aws\.access_key/g)).toHaveLength(1);
  });

  test("a substring of the matched span does not suppress it", () => {
    const base = git(["rev-parse", "HEAD"]);
    commit("compose.txt", "DATABASE_URL=" + DEV_URL + "\n", "dev url");
    const head = commitAllowlist("app:devpass\n");
    const { code, stderr } = runHook(pushOf(base, head));
    expect(code).toBe(1);
    expect(stderr).toContain("db.url_with_password");
    expect(stderr).toContain("suppressed 0 finding(s) in this push.");
  });

  test("the whole matched URL suppresses that URL only", () => {
    const base = git(["rev-parse", "HEAD"]);
    const prodUrl = ["postgres://", "app:devpass", "@prod.internal:5432"].join("");
    commit("compose.txt", "DATABASE_URL=" + DEV_URL + "\nPROD_URL=" + prodUrl + "\n", "two urls");
    const head = commitAllowlist(DEV_URL + "\n");
    const { code, stderr } = runHook(pushOf(base, head));
    expect(code).toBe(1);
    expect(stderr).toContain("HIGH  db.url_with_password  compose.txt:1");
    expect(stderr).toMatch(/BLOCKED[\s\S]*HIGH {2}db\.url_with_password/);
  });

  test("an uncommitted allowlist in the working tree suppresses nothing", () => {
    const base = git(["rev-parse", "HEAD"]);
    const head = commit("config.txt", "key " + FAKE_AWS_KEY + "\n", "add key");
    fs.writeFileSync(path.join(repo, HOOK_ALLOWLIST), FAKE_AWS_KEY + "\n");
    const { code, stderr } = runHook(pushOf(base, head));
    expect(code).toBe(1);
    expect(stderr).not.toContain("suppressed");
  });

  test("an oversized allowlist is ignored and the scan stays strict", () => {
    const base = git(["rev-parse", "HEAD"]);
    commit("config.txt", "key " + FAKE_AWS_KEY + "\n", "add key");
    const head = commitAllowlist(FAKE_AWS_KEY + "\n" + "#".repeat(65 * 1024) + "\n");
    const { code, stderr } = runHook(pushOf(base, head));
    expect(code).toBe(1);
    expect(stderr).toContain("is over 65536 bytes; ignoring it");
  });

  test("entries cover MEDIUM emails alongside gstack.redact.allowEmail", () => {
    const base = git(["rev-parse", "HEAD"]);
    git(["config", "--add", "gstack.redact.allowEmail", "carol@corp.io"]);
    commit("notes.md", "contact bob@corp.io or carol@corp.io or dave@corp.io\n", "contacts");
    const head = commitAllowlist("  bob@corp.io  \n");
    const { code, stderr } = runHook(pushOf(base, head));
    expect(code).toBe(0);
    expect(stderr).toContain("MEDIUM  pii.email  notes.md:1");
    expect(stderr).toContain("suppressed 2 finding(s)");
    expect(stderr).toContain("1 MEDIUM finding(s) in pushed diff");
  });

  test("the block message names the allowlist without one present", () => {
    const base = git(["rev-parse", "HEAD"]);
    const head = commit("config.txt", "key " + FAKE_AWS_KEY + "\n", "add key");
    const { code, stderr } = runHook(pushOf(base, head));
    expect(code).toBe(1);
    expect(stderr).toContain("commit its exact matched text as a line of .gstack-redact-allowlist");
    expect(stderr).not.toContain("suppressed");
  });
});

describe("diff direction + special refs", () => {
  test("only NEW content is scanned (remote..local), not pre-existing", () => {
    // Put a secret in the FIRST commit (already on remote), then push a clean commit.
    const withSecret = commit("old.txt", FAKE_AWS_KEY + "\n", "old secret already pushed");
    const clean = commit("new.txt", "totally clean\n", "new clean commit");
    // remote already has withSecret; we push only the clean commit on top.
    const { code } = runHook(`refs/heads/main ${clean} refs/heads/main ${withSecret}\n`);
    expect(code).toBe(0); // pre-existing secret is not in the pushed delta
  });

  test("new branch (zero remote sha) scans commits unique to the branch", () => {
    const head = commit("feature.txt", "ghp_" + "a".repeat(36) + "\n", "feature with token");
    const { code, stderr } = runHook(`refs/heads/feat ${head} refs/heads/feat ${ZERO}\n`);
    expect(code).toBe(1);
    expect(stderr).toContain("github.pat");
  });

  test("branch delete (zero local sha) is skipped", () => {
    const { code } = runHook(`(delete) ${ZERO} refs/heads/old ${git(["rev-parse", "HEAD"])}\n`);
    expect(code).toBe(0);
  });
});

describe("fail closed on unscannable diffs (#1946)", () => {
  test("a diff git cannot compute BLOCKS the push and names the escape valve", () => {
    // Bogus-but-well-formed SHAs: git diff exits non-zero, the old git()
    // helper returned "" and the push sailed through unscanned.
    const bogusLocal = "a".repeat(40);
    const bogusRemote = "b".repeat(40);
    const { code, stderr } = runHook(
      `refs/heads/main ${bogusLocal} refs/heads/main ${bogusRemote}\n`,
    );
    expect(code).toBe(1);
    expect(stderr).toContain("could not compute the pushed diff");
    expect(stderr).toContain("GSTACK_REDACT_PREPUSH=skip");
  });

  test("an empty-but-successful diff still passes (no-op push)", () => {
    const head = git(["rev-parse", "HEAD"]);
    // remote == local: diff succeeds and is empty — must NOT block.
    const { code } = runHook(`refs/heads/main ${head} refs/heads/main ${head}\n`);
    expect(code).toBe(0);
  });

  test("a remote sha absent locally (shallow clone / stale fetch) falls back to scanning MORE, not blocking", () => {
    // Adversarial review finding 8: remote..local can't resolve when the
    // remote tip object isn't in the local odb. The fallback scans the
    // merge-base/empty-tree range — a secret in the pushed content still
    // blocks; a clean push passes instead of hard-failing.
    const fakeRemoteSha = "c".repeat(40);
    const head = commit("secrets.txt", "key " + FAKE_AWS_KEY + "\n", "leaky commit");
    const { code, stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${fakeRemoteSha}\n`);
    expect(code).toBe(1); // fallback range still catches the credential
    expect(stderr).toContain("aws.access_key");
    expect(stderr).not.toContain("could not compute the pushed diff");
  });

  // POSIX-only, for two independent reasons. `spawnSync` reports
  // `status === null` only when a child dies from a signal, and Windows has no
  // equivalent — a force-killed process surfaces a non-zero exit code there — so
  // the branch this test names is unreachable. The stub below is also a
  // `#!/bin/sh` file named `git`, which Windows will not execute at all, since
  // process creation resolves commands through PATHEXT (.exe/.cmd/.bat) and
  // ignores the shebang. A Windows variant would have to assert the non-zero
  // exit path instead, i.e. a different branch than the name claims, so it is
  // skipped rather than rewritten. Gate style follows
  // test/session-runner-timeout.test.ts and test/setup-emoji-font.test.ts.
  test.skipIf(process.platform === "win32")(
    "a diff killed by a signal (null status — the maxBuffer/kill class) BLOCKS",
    () => {
      // Stub git: probes delegate to the real git; the diff invocation kills
      // itself, producing spawnSync status === null. This is the exact branch
      // gitStrict's docstring names (oversized-diff overflow is delivered the
      // same way) — pre-landing review flagged it as untested.
      const realGit = Bun.which("git") || "/usr/bin/git";
      const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "prepush-stubgit-"));
      try {
        const stub = `#!/bin/sh\nif [ "$1" = "diff" ]; then kill -KILL $$; fi\nexec "${realGit}" "$@"\n`;
        fs.writeFileSync(path.join(stubDir, "git"), stub);
        fs.chmodSync(path.join(stubDir, "git"), 0o755);

        const base = git(["rev-parse", "HEAD"]);
        const head = commit("clean.txt", "clean content\n", "clean commit");
        const { code, stderr } = runHook(
          `refs/heads/main ${head} refs/heads/main ${base}\n`,
          prependPath(stubDir),
        );
        expect(code).toBe(1);
        expect(stderr).toContain("could not compute the pushed diff");
        expect(stderr).toContain("GSTACK_REDACT_PREPUSH=skip");
      } finally {
        fs.rmSync(stubDir, { recursive: true, force: true });
      }
    },
  );
});

describe("install UX surfaces (#1946 / eng review D3+D10)", () => {
  const ROOT = path.resolve(import.meta.dir, "..");

  test("setup carries the hint only — never a per-repo install (it runs in the wrong repo)", () => {
    const setup = fs.readFileSync(path.join(ROOT, "setup"), "utf8");
    expect(setup).toContain("redact_prepush_hook");
    // The hint must not invoke the installer from setup.
    expect(setup).not.toContain("install-prepush-hook");
  });

  // #1946 / maintainer decision 6: setup asks ONCE for consent on a real TTY,
  // records the answer to the existing redact_prepush_hook key, and keeps the
  // hint-only posture everywhere else. Default stays FALSE; setup never
  // installs the hook itself (the assertion above pins that).
  describe("one-time consent prompt in setup (#1946, decision 6)", () => {
    const setup = fs.readFileSync(path.join(ROOT, "setup"), "utf8");
    const block = setup.slice(setup.indexOf("# ─── Redact pre-push guard consent"));
    const readyLine = setup.slice(setup.indexOf("_setup_ready_line() {"), setup.indexOf("\n}\n", setup.indexOf("_setup_ready_line() {")) + 3);

    test("prompt is gated on key ABSENCE and a real TTY, with a timed default-N read", () => {
      expect(block).toContain("grep -q '^redact_prepush_hook:'");
      expect(block).toContain('[ -t 0 ] && [ -t 1 ]');
      expect(block).toContain("[y/N]");
      expect(block).toContain('read -t "$_REDACT_PROMPT_TIMEOUT"');
    });

    test("an explicit answer persists true/false; timeout persists NOTHING", () => {
      expect(block).toContain("set redact_prepush_hook true");
      expect(block).toContain("set redact_prepush_hook false");
      // The timeout branch must not write the key (a silent decline would
      // permanently suppress the ask without the user ever seeing it). The
      // branch's hint TEXT mentions the command; the executable invocation is
      // the quoted "$GSTACK_CONFIG" form.
      const timeoutBranch = block.slice(block.indexOf("*)"), block.indexOf("esac"));
      expect(timeoutBranch).not.toContain('"$GSTACK_CONFIG" set redact_prepush_hook');
    });

    test("non-interactive setup keeps the hint-only posture (no prompt, no key write)", () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-consent-"));
      try {
        const script = [
          "QUIET=0",
          'log() { echo "$@"; }',
          `GSTACK_CONFIG="${path.join(ROOT, "bin", "gstack-config")}"`,
          readyLine,
          block,
        ].join("\n");
        const r = spawnSync("bash", ["-c", script], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"], // stdin not a TTY
          env: gitEnv({ GSTACK_HOME: home }),
          timeout: 15_000,
        });
        expect(r.status).toBe(0);
        expect(r.stdout).toContain("Tip:");
        expect(r.stdout).not.toContain("[y/N]");
        const cfg = path.join(home, "config.yaml");
        const cfgText = fs.existsSync(cfg) ? fs.readFileSync(cfg, "utf8") : "";
        expect(cfgText).not.toContain("redact_prepush_hook");
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    test("a recorded answer is never re-asked (key present → silent)", () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-consent-set-"));
      try {
        fs.writeFileSync(path.join(home, "config.yaml"), "redact_prepush_hook: false\n");
        const script = [
          "QUIET=0",
          'log() { echo "$@"; }',
          `GSTACK_CONFIG="${path.join(ROOT, "bin", "gstack-config")}"`,
          readyLine,
          block,
        ].join("\n");
        const r = spawnSync("bash", ["-c", script], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: gitEnv({ GSTACK_HOME: home }),
          timeout: 15_000,
        });
        expect(r.status).toBe(0);
        expect(r.stdout.trim()).toBe("");
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });
  });
});

describe("escape valve", () => {
  test("GSTACK_REDACT_PREPUSH=skip bypasses + logs", () => {
    const base = git(["rev-parse", "HEAD"]);
    const head = commit("config.txt", "key " + FAKE_AWS_KEY + "\n", "add key");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ghome-"));
    const { code } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`, {
      GSTACK_REDACT_PREPUSH: "skip",
      GSTACK_HOME: home,
    });
    expect(code).toBe(0);
    const log = fs.readFileSync(path.join(home, "security", "prepush-skip.jsonl"), "utf8");
    expect(log).toContain("env-skip");
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe("install / chaining", () => {
  test("install creates a managed hook; existing hook preserved + chained", () => {
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const existing = path.join(hookDir, "pre-push");
    fs.writeFileSync(existing, "#!/usr/bin/env bash\necho mine\n", { mode: 0o755 });

    const r = spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, encoding: "utf8", timeout: 30_000, env: gitEnv() });
    expect(r.status).toBe(0);
    const installed = fs.readFileSync(existing, "utf8");
    expect(installed).toContain("gstack-redact pre-push (managed)");
    expect(fs.existsSync(path.join(hookDir, "pre-push.local"))).toBe(true);
    expect(fs.readFileSync(path.join(hookDir, "pre-push.local"), "utf8")).toContain("echo mine");
  });

  test("unmanaged pre-push next to an existing pre-push.local is refused without modifying either", () => {
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "pre-push");
    const local = path.join(hookDir, "pre-push.local");
    const hookBody = "#!/usr/bin/env bash\necho other-tool\n";
    const localBody = "#!/usr/bin/env bash\necho user-hook\n";
    fs.writeFileSync(hook, hookBody, { mode: 0o755 });
    fs.writeFileSync(local, localBody, { mode: 0o755 });

    const r = spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, encoding: "utf8", timeout: 30_000, env: gitEnv() });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("already exists; refusing to overwrite either");
    expect(fs.readFileSync(hook, "utf8")).toBe(hookBody);
    expect(fs.readFileSync(local, "utf8")).toBe(localBody);
  });

  test("reinstall after another tool replaces pre-push preserves the originally chained pre-push.local", () => {
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "pre-push");
    const local = path.join(hookDir, "pre-push.local");
    const hookA = "#!/usr/bin/env bash\necho USER-HOOK-A\n";
    const hookB = "#!/usr/bin/env bash\necho OTHER-TOOL-HOOK-B\n";
    fs.writeFileSync(hook, hookA, { mode: 0o755 });

    const first = spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, encoding: "utf8", timeout: 30_000, env: gitEnv() });
    expect(first.status).toBe(0);
    expect(fs.readFileSync(local, "utf8")).toBe(hookA);

    fs.writeFileSync(hook, hookB, { mode: 0o755 });
    const second = spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, encoding: "utf8", timeout: 30_000, env: gitEnv() });
    expect(second.status).toBe(1);
    expect(second.stderr).toContain("already exists; refusing to overwrite either");
    expect(fs.readFileSync(local, "utf8")).toBe(hookA);
    expect(fs.readFileSync(hook, "utf8")).toBe(hookB);
  });

  test("installing when pre-push is absent leaves an existing pre-push.local untouched and chains it", () => {
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "pre-push");
    const local = path.join(hookDir, "pre-push.local");
    const localBody = "#!/usr/bin/env bash\necho EXISTING-LOCAL\n";
    fs.writeFileSync(local, localBody, { mode: 0o755 });

    const r = spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, encoding: "utf8", timeout: 30_000, env: gitEnv() });
    expect(r.status).toBe(0);
    expect(fs.readFileSync(hook, "utf8")).toContain("gstack-redact pre-push (managed)");
    expect(fs.readFileSync(local, "utf8")).toBe(localBody);
  });

  test.skipIf(process.platform === "win32")("dangling symlinks at pre-push.local or pre-push are refused without overwriting", () => {
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "pre-push");
    const local = path.join(hookDir, "pre-push.local");
    const missingLocalTarget = path.join(repo, "nonexistent-local-target");
    const missingHookTarget = path.join(repo, "nonexistent-hook-target");

    const hookBody = "#!/usr/bin/env bash\necho unmanaged\n";
    fs.writeFileSync(hook, hookBody, { mode: 0o755 });
    fs.symlinkSync(missingLocalTarget, local);

    const rLocal = spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, encoding: "utf8", timeout: 30_000, env: gitEnv() });
    expect(rLocal.status).toBe(1);
    expect(rLocal.stderr).toContain("already exists; refusing to overwrite either");
    expect(fs.readFileSync(hook, "utf8")).toBe(hookBody);
    expect(fs.readlinkSync(local)).toBe(missingLocalTarget);

    fs.unlinkSync(hook);
    fs.unlinkSync(local);
    fs.symlinkSync(missingHookTarget, hook);

    const rHook = spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, encoding: "utf8", timeout: 30_000, env: gitEnv() });
    expect(rHook.status).toBe(1);
    expect(rHook.stderr).toContain("dangling symlink; refusing to overwrite it");
    expect(fs.readlinkSync(hook)).toBe(missingHookTarget);
    expect(fs.existsSync(missingHookTarget)).toBe(false);

    fs.unlinkSync(hook);
    fs.symlinkSync(hook, hook);
    const rLoop = spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, encoding: "utf8", timeout: 30_000, env: gitEnv() });
    expect(rLoop.status).toBe(1);
    expect(rLoop.stderr).toContain("unreadable symlink (ELOOP); refusing to overwrite it");
    expect(fs.readlinkSync(hook)).toBe(hook);
  });

  test("concurrent installs never overwrite pre-push.local or create a self-chaining wrapper", async () => {
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "pre-push");
    const local = path.join(hookDir, "pre-push.local");
    const marker = path.join(repo, "concurrent-seen.txt");
    const userHook = `#!/usr/bin/env bash\necho USER-HOOK-A >> ${JSON.stringify(marker)}\nexit 0\n`;
    fs.writeFileSync(hook, userHook, { mode: 0o755 });

    const procs = Array.from({ length: 4 }, () =>
      Bun.spawn(["bun", REDACT, "install-prepush-hook"], {
        cwd: repo,
        env: gitEnv(),
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const results = await Promise.all(
      procs.map(async (p) => ({
        status: await p.exited,
        stderr: await new Response(p.stderr).text(),
      })),
    );

    expect(results.some((r) => r.status === 0)).toBe(true);
    for (const r of results) {
      if (r.status !== 0) {
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(
          /(already exists; refusing to overwrite either|changed during install; refusing to overwrite)/,
        );
      }
    }
    expect(fs.readdirSync(hookDir).filter((f) => f.startsWith(".pre-push.gstack."))).toEqual([]);
    expect(fs.readFileSync(local, "utf8")).toBe(userHook);
    expect(fs.readFileSync(local, "utf8")).not.toContain("gstack-redact pre-push (managed)");
    expect(fs.readFileSync(hook, "utf8")).toContain("gstack-redact pre-push (managed)");

    // Execute the installed hook to verify it chains to USER-HOOK-A without recursing.
    const run = spawnSync("bash", [hook], {
      cwd: repo,
      input: Buffer.from(`refs/heads/main ${"d".repeat(40)} refs/heads/main ${ZERO}\n`),
      encoding: "utf8",
      env: gitEnv({ GSTACK_REDACT_PREPUSH: "skip", GSTACK_HOME: stateHome }),
      timeout: 15_000,
    });
    expect(run.status).toBe(0);
    expect(fs.readFileSync(marker, "utf8").trim()).toBe("USER-HOOK-A");
  });

  test.skipIf(process.platform === "win32")("a valid unmanaged symlink at pre-push is preserved as a symlink without rewriting its target", () => {
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "pre-push");
    const local = path.join(hookDir, "pre-push.local");
    const extTarget = path.join(repo, "external-hook.sh");
    const extBody = "#!/usr/bin/env bash\necho EXTERNAL-SYMLINK-HOOK\n";
    fs.writeFileSync(extTarget, extBody, { mode: 0o755 });
    fs.symlinkSync(extTarget, hook);

    const first = spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, encoding: "utf8", timeout: 30_000, env: gitEnv() });
    expect(first.status).toBe(0);
    expect(fs.lstatSync(local).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(local)).toBe(extTarget);
    expect(fs.lstatSync(hook).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(hook, "utf8")).toContain("gstack-redact pre-push (managed)");
    expect(fs.readFileSync(extTarget, "utf8")).toBe(extBody);

    // Replacing pre-push with another symlink while pre-push.local exists refuses cleanly.
    const otherTarget = path.join(repo, "other-hook.sh");
    fs.writeFileSync(otherTarget, "#!/usr/bin/env bash\necho OTHER\n", { mode: 0o755 });
    fs.unlinkSync(hook);
    fs.symlinkSync(otherTarget, hook);
    const second = spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, encoding: "utf8", timeout: 30_000, env: gitEnv() });
    expect(second.status).toBe(1);
    expect(second.stderr).toContain("already exists; refusing to overwrite either");
    expect(fs.readlinkSync(local)).toBe(extTarget);
    expect(fs.readlinkSync(hook)).toBe(otherTarget);
  });

  test.skipIf(process.platform !== "linux")("a non-UTF-8 symlink target at pre-push is preserved verbatim and restored on uninstall", () => {
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "pre-push");
    const local = path.join(hookDir, "pre-push.local");
    const marker = path.join(repo, "non-utf8-seen.txt");
    const rawTarget = Buffer.concat([Buffer.from(path.join(repo, "hook-")), Buffer.from([0xff, 0xfe, 0x61])]);
    fs.writeFileSync(rawTarget, `#!/usr/bin/env bash\necho NON-UTF8-RAN >> ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });
    fs.symlinkSync(rawTarget, hook);

    const installed = spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, encoding: "utf8", timeout: 30_000, env: gitEnv() });
    expect(installed.status).toBe(0);
    expect(fs.lstatSync(local).isSymbolicLink()).toBe(true);
    expect(Buffer.compare(fs.readlinkSync(local, { encoding: "buffer" }), rawTarget)).toBe(0);
    expect(fs.existsSync(local)).toBe(true);

    const run = spawnSync("bash", [hook], {
      cwd: repo,
      input: Buffer.from(`refs/heads/main ${"e".repeat(40)} refs/heads/main ${ZERO}\n`),
      encoding: "utf8",
      env: gitEnv({ GSTACK_REDACT_PREPUSH: "skip", GSTACK_HOME: stateHome }),
      timeout: 15_000,
    });
    expect(run.status).toBe(0);
    expect(fs.readFileSync(marker, "utf8").trim()).toBe("NON-UTF8-RAN");

    const uninstalled = spawnSync("bun", [REDACT, "uninstall-prepush-hook"], { cwd: repo, encoding: "utf8", timeout: 30_000, env: gitEnv() });
    expect(uninstalled.status).toBe(0);
    expect(fs.lstatSync(hook).isSymbolicLink()).toBe(true);
    expect(Buffer.compare(fs.readlinkSync(hook, { encoding: "buffer" }), rawTarget)).toBe(0);
    expect(fs.existsSync(local)).toBe(false);
  });

  test("concurrent hook-manager edits during install are refused without losing the updated hook or stranding pre-push.local", async () => {
    const mod = (await import(REDACT)) as {
      installPrepushHookAt: (
        dir: string,
        prepushBin: string,
        ioOverrides?: Record<string, unknown>,
      ) => { exitCode: number };
    };
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "pre-push");
    const local = path.join(hookDir, "pre-push.local");
    const hookA = "#!/usr/bin/env bash\necho HOOK-A\n";
    const hookB = "#!/usr/bin/env bash\necho HOOK-B-UPDATED\n";

    // Window 1: atomic replacement of pre-push between read and linkSync.
    fs.writeFileSync(hook, hookA, { mode: 0o755 });
    let out = "";
    let err = "";
    const rAtomicBeforeLink = mod.installPrepushHookAt(hookDir, PREPUSH, {
      linkSync: (src: fs.PathLike, dst: fs.PathLike) => {
        const swap = path.join(hookDir, ".external-swap.tmp");
        fs.writeFileSync(swap, hookB, { mode: 0o755 });
        fs.renameSync(swap, hook);
        fs.linkSync(src, dst);
      },
      writeStdout: (s: string) => { out += s; },
      writeStderr: (s: string) => { err += s; },
    });
    expect(rAtomicBeforeLink.exitCode).toBe(1);
    expect(err).toContain("changed during install; refusing to overwrite");
    expect(out).toBe("");
    expect(fs.readFileSync(hook, "utf8")).toBe(hookB);
    expect(fs.existsSync(local)).toBe(false);
    expect(fs.readdirSync(hookDir).filter((f) => f.startsWith(".pre-push.gstack."))).toEqual([]);

    // Window 2: in-place edit of pre-push between read and linkSync.
    fs.writeFileSync(hook, hookA, { mode: 0o755 });
    out = "";
    err = "";
    const rInPlaceBeforeLink = mod.installPrepushHookAt(hookDir, PREPUSH, {
      linkSync: (src: fs.PathLike, dst: fs.PathLike) => {
        fs.writeFileSync(hook, hookB, { mode: 0o755 });
        fs.linkSync(src, dst);
      },
      writeStdout: (s: string) => { out += s; },
      writeStderr: (s: string) => { err += s; },
    });
    expect(rInPlaceBeforeLink.exitCode).toBe(1);
    expect(err).toContain("changed during install; refusing to overwrite");
    expect(out).toBe("");
    expect(fs.readFileSync(hook, "utf8")).toBe(hookB);
    expect(fs.existsSync(local)).toBe(false);

    // Window 3: atomic replacement of pre-push between linkSync and renameSync.
    fs.writeFileSync(hook, hookA, { mode: 0o755 });
    out = "";
    err = "";
    const rAfterLink = mod.installPrepushHookAt(hookDir, PREPUSH, {
      linkSync: (src: fs.PathLike, dst: fs.PathLike) => {
        fs.linkSync(src, dst);
        const swap = path.join(hookDir, ".external-swap2.tmp");
        fs.writeFileSync(swap, hookB, { mode: 0o755 });
        fs.renameSync(swap, hook);
      },
      writeStdout: (s: string) => { out += s; },
      writeStderr: (s: string) => { err += s; },
    });
    expect(rAfterLink.exitCode).toBe(1);
    expect(err).toContain("changed during install; refusing to overwrite");
    expect(out).toBe("");
    expect(fs.readFileSync(hook, "utf8")).toBe(hookB);
    expect(fs.existsSync(local)).toBe(false);
    expect(fs.readdirSync(hookDir).filter((f) => f.startsWith(".pre-push.gstack."))).toEqual([]);

    // Retry after concurrent writer settles succeeds cleanly and chains HOOK-B.
    const retry = mod.installPrepushHookAt(hookDir, PREPUSH, {
      writeStdout: (s: string) => { out += s; },
      writeStderr: (s: string) => { err += s; },
    });
    expect(retry.exitCode).toBe(0);
    expect(fs.readFileSync(local, "utf8")).toBe(hookB);
    expect(fs.readFileSync(hook, "utf8")).toContain("gstack-redact pre-push (managed)");

    // Window 4: pre-push created externally while installing into an absent repo.
    fs.unlinkSync(hook);
    fs.unlinkSync(local);
    out = "";
    err = "";
    const rAbsentRace = mod.installPrepushHookAt(hookDir, PREPUSH, {
      linkSync: (src: fs.PathLike, dst: fs.PathLike) => {
        fs.writeFileSync(hook, hookB, { mode: 0o755 });
        fs.linkSync(src, dst);
      },
      writeStdout: (s: string) => { out += s; },
      writeStderr: (s: string) => { err += s; },
    });
    expect(rAbsentRace.exitCode).toBe(1);
    expect(err).toContain("changed during install; refusing to overwrite");
    expect(out).toBe("");
    expect(fs.readFileSync(hook, "utf8")).toBe(hookB);
    expect(fs.readdirSync(hookDir).filter((f) => f.startsWith(".pre-push.gstack."))).toEqual([]);
  });

  test("publication failure rolls back only our newly created pre-push.local, prints no false success, and stays retryable", async () => {
    const mod = (await import(REDACT)) as {
      installPrepushHookAt: (
        dir: string,
        prepushBin: string,
        ioOverrides?: Record<string, unknown>,
      ) => { exitCode: number };
    };
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "pre-push");
    const local = path.join(hookDir, "pre-push.local");
    const userHook = "#!/usr/bin/env bash\necho USER-ORIGINAL\n";
    fs.writeFileSync(hook, userHook, { mode: 0o755 });

    let out = "";
    let err = "";
    expect(() =>
      mod.installPrepushHookAt(hookDir, PREPUSH, {
        renameSync: () => {
          const e = new Error("ENOSPC: no space left on device") as NodeJS.ErrnoException;
          e.code = "ENOSPC";
          throw e;
        },
        writeStdout: (s: string) => { out += s; },
        writeStderr: (s: string) => { err += s; },
      }),
    ).toThrow("ENOSPC");

    expect(out).toBe("");
    expect(fs.readFileSync(hook, "utf8")).toBe(userHook);
    expect(fs.existsSync(local)).toBe(false);
    expect(fs.readdirSync(hookDir).filter((f) => f.startsWith(".pre-push.gstack."))).toEqual([]);

    // Retrying once space is available succeeds cleanly (not poisoned by a stranded pre-push.local).
    const retry = mod.installPrepushHookAt(hookDir, PREPUSH, {
      writeStdout: (s: string) => { out += s; },
      writeStderr: (s: string) => { err += s; },
    });
    expect(retry.exitCode).toBe(0);
    expect(out).toContain("preserved existing hook as pre-push.local (chained).");
    expect(out).toContain("installed pre-push hook");
    expect(fs.readFileSync(local, "utf8")).toBe(userHook);
    expect(fs.readFileSync(hook, "utf8")).toContain("gstack-redact pre-push (managed)");
  });

  test("hardlink-unsupported filesystems fall back to verified no-replace copy and still protect against concurrent edits", async () => {
    const mod = (await import(REDACT)) as {
      installPrepushHookAt: (
        dir: string,
        prepushBin: string,
        ioOverrides?: Record<string, unknown>,
      ) => { exitCode: number };
    };
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "pre-push");
    const local = path.join(hookDir, "pre-push.local");
    const userHook = "#!/usr/bin/env bash\necho FAT32-HOOK\n";
    fs.writeFileSync(hook, userHook, { mode: 0o755 });

    let out = "";
    let err = "";
    const enotsup = () => {
      const e = new Error("ENOTSUP: hard links not supported") as NodeJS.ErrnoException;
      e.code = "ENOTSUP";
      throw e;
    };
    const r = mod.installPrepushHookAt(hookDir, PREPUSH, {
      linkSync: enotsup,
      writeStdout: (s: string) => { out += s; },
      writeStderr: (s: string) => { err += s; },
    });
    expect(r.exitCode).toBe(0);
    expect(fs.readFileSync(local, "utf8")).toBe(userHook);
    expect(fs.readFileSync(hook, "utf8")).toContain("gstack-redact pre-push (managed)");

    // Under ENOTSUP fallback, a concurrent edit before copy still refuses without overwriting.
    fs.unlinkSync(hook);
    fs.unlinkSync(local);
    const hookB = "#!/usr/bin/env bash\necho FAT32-UPDATED\n";
    fs.writeFileSync(hook, userHook, { mode: 0o755 });
    out = "";
    err = "";
    const rChanged = mod.installPrepushHookAt(hookDir, PREPUSH, {
      linkSync: () => {
        fs.writeFileSync(hook, hookB, { mode: 0o755 });
        enotsup();
      },
      writeStdout: (s: string) => { out += s; },
      writeStderr: (s: string) => { err += s; },
    });
    expect(rChanged.exitCode).toBe(1);
    expect(err).toContain("changed during install; refusing to overwrite");
    expect(out).toBe("");
    expect(fs.readFileSync(hook, "utf8")).toBe(hookB);
    expect(fs.existsSync(local)).toBe(false);
  });

  // Regression: `_input="$(cat)"` strips the trailing newline, so a chained
  // shell hook using `while read` never entered its loop body for the final
  // (usually only) ref line — it saw zero refs and exited 0, failing OPEN.
  test("chained pre-push.local receives the final ref line (trailing newline preserved)", () => {
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, timeout: 30_000, env: gitEnv() });

    const seen = path.join(repo, "seen.txt");
    fs.writeFileSync(
      path.join(hookDir, "pre-push.local"),
      `#!/usr/bin/env bash\nwhile read -r a b c d; do echo "$a $b $c $d" >> ${JSON.stringify(seen)}; done\nexit 0\n`,
      { mode: 0o755 },
    );

    const sha = "a".repeat(40);
    const line = `refs/heads/main ${sha} refs/heads/main ${ZERO}\n`;
    const r = spawnSync("bash", [path.join(hookDir, "pre-push")], {
      cwd: repo,
      input: Buffer.from(line),
      encoding: "utf8",
      env: gitEnv({ GSTACK_REDACT_PREPUSH: "skip", GSTACK_HOME: stateHome }),
      timeout: 30_000,
    });
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(stateHome, "security", "prepush-skip.jsonl"), "utf8")).toContain("env-skip");
    expect(fs.existsSync(seen)).toBe(true);
    expect(fs.readFileSync(seen, "utf8").trim()).toBe(
      `refs/heads/main ${sha} refs/heads/main ${ZERO}`,
    );
  });

  test("a blocking pre-push.local still short-circuits the push", () => {
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, timeout: 30_000, env: gitEnv() });
    fs.writeFileSync(
      path.join(hookDir, "pre-push.local"),
      "#!/usr/bin/env bash\nwhile read -r _a _b _c _d || [ -n \"${_a:-}\" ]; do exit 1; done\nexit 0\n",
      { mode: 0o755 },
    );
    const r = spawnSync("bash", [path.join(hookDir, "pre-push")], {
      cwd: repo,
      input: Buffer.from(`refs/heads/main ${"b".repeat(40)} refs/heads/main ${ZERO}\n`),
      encoding: "utf8",
      env: gitEnv({ GSTACK_REDACT_PREPUSH: "skip", GSTACK_HOME: stateHome }),
      timeout: 30_000,
    });
    expect(r.status).toBe(1);
  });

  test("a pre-push.local that exits without reading its input decides by its own exit code", () => {
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, timeout: 30_000, env: gitEnv() });
    // More than a pipe holds, so the wrapper is still writing when the hook exits.
    const refs = Array.from({ length: 2_000 }, (_, i) => `refs/heads/b${i} ${"b".repeat(40)} refs/heads/b${i} ${ZERO}\n`).join("");
    for (const code of [0, 3]) {
      fs.writeFileSync(path.join(hookDir, "pre-push.local"), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
      const r = spawnSync("bash", [path.join(hookDir, "pre-push")], {
        cwd: repo,
        input: Buffer.from(refs),
        encoding: "utf8",
        env: gitEnv({ GSTACK_REDACT_PREPUSH: "skip", GSTACK_HOME: stateHome }),
        timeout: 30_000,
      });
      expect(r.status).toBe(code);
      expect(r.stderr).not.toContain("roken pipe");
    }
  });

  test("a push through a hook an earlier release installed replaces it, and leaves an edited one alone", () => {
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "pre-push");
    const earlier = (...read: string[]) => ["#!/usr/bin/env bash", "# gstack-redact pre-push (managed)", "set -euo pipefail", ...read,
      '_local="$(git rev-parse --git-path hooks/pre-push.local)"', 'if [ -x "$_local" ]; then', `  printf '%s' "$_input" | "$_local" "$@" || exit $?`, "fi",
      `printf '%s' "$_input" | bun ${JSON.stringify(PREPUSH)} "$@"`, ""].join("\n");
    const first = earlier('_input="$(cat)"');
    const second = earlier('_input="$(cat; printf x)"', '_input="${_input%x}"');
    const local = "#!/bin/sh\ncat > /dev/null\n";
    fs.writeFileSync(path.join(hookDir, "pre-push.local"), local, { mode: 0o755 });
    const origin = path.join(stateHome, "origin.git");
    git(["init", "-q", "--bare", origin]);
    for (const [i, text] of [first, second, `${second}echo mine\n`].entries()) {
      fs.writeFileSync(hook, text, { mode: 0o755 });
      const r = spawnSync("git", ["push", "-q", origin, `HEAD:refs/heads/b${i}`], { cwd: repo, encoding: "utf8", timeout: 30_000, env: gitEnv({ GSTACK_HOME: stateHome }) });
      expect(r.status, r.stderr).toBe(0);
      const after = fs.readFileSync(hook, "utf8");
      if (i === 2) expect(after).toBe(text);
      else expect(after).not.toContain(`printf '%s' "$_input" | "$_local"`);
      expect(fs.readFileSync(path.join(hookDir, "pre-push.local"), "utf8")).toBe(local);
      expect(git(["ls-remote", origin, `refs/heads/b${i}`])).not.toBe("");
    }
  });

  test("an edit its owner saves at the moment a push replaces an earlier hook is kept, and so is the replaced hook", async () => {
    const { replaceEarlierPrepushHook } = (await import(REDACT)) as {
      replaceEarlierPrepushHook: (dir: string, prepushBin: string, exchange: (a: string, b: string) => boolean, say: (s: string) => void) => void;
    };
    const { exchangeFiles } = await import("../lib/exchange-files");
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "pre-push");
    const earlier = ["#!/usr/bin/env bash", "# gstack-redact pre-push (managed)", "set -euo pipefail", '_input="$(cat)"', '_local="$(git rev-parse --git-path hooks/pre-push.local)"',
      'if [ -x "$_local" ]; then', `  printf '%s' "$_input" | "$_local" "$@" || exit $?`, "fi", `printf '%s' "$_input" | bun ${JSON.stringify(PREPUSH)} "$@"`, ""].join("\n");
    const edited = `${earlier}echo mine\n`;
    let said = "";
    const replace = (exchange: typeof exchangeFiles) => { said = ""; replaceEarlierPrepushHook(hookDir, PREPUSH, exchange, (s) => { said += s; }); };
    const names = () => fs.readdirSync(hookDir).filter((n) => n.includes("pre-push") && !n.endsWith(".sample")).sort();
    const temporary = () => names().filter((n) => n.endsWith(".tmp")).map((n) => fs.readFileSync(path.join(hookDir, n), "utf8"));
    const saveThen = (save: () => void) => { let saved = false; return (a: string, b: string) => { if (!saved) save(); saved = true; return exchangeFiles(a, b); }; };

    for (const save of [() => fs.writeFileSync(hook, edited), () => { fs.writeFileSync(`${hook}.swp`, edited); fs.renameSync(`${hook}.swp`, hook); }]) {
      fs.writeFileSync(hook, earlier, { mode: 0o755 });
      replace(saveThen(save));
      expect(fs.readFileSync(hook, "utf8")).toBe(edited);
      expect(said).toBe("");
      for (const n of names()) if (n.endsWith(".tmp")) fs.unlinkSync(path.join(hookDir, n));
      expect(names()).toEqual(["pre-push"]);
    }

    fs.writeFileSync(hook, earlier, { mode: 0o755 });
    replace(saveThen(() => fs.unlinkSync(hook)));
    expect(names()).toEqual([]);

    fs.writeFileSync(hook, earlier, { mode: 0o755 });
    replace(() => false);
    expect(fs.readFileSync(hook, "utf8")).toBe(earlier);
    expect(said).toContain("gstack-redact install-prepush-hook");

    if (process.platform === "win32") return;
    let open = -1;
    replace(saveThen(() => {
      replaceEarlierPrepushHook(hookDir, PREPUSH, exchangeFiles, () => {});
      open = fs.openSync(hook, "a");
    }));
    fs.writeSync(open, "echo mine\n");
    fs.closeSync(open);
    expect(fs.readFileSync(hook, "utf8")).toContain("_refs()");
    expect(fs.readFileSync(`${hook}.earlier`, "utf8")).toBe(earlier);
    expect(temporary()).toEqual([expect.stringContaining("echo mine")]);
    expect(said).toBe("");
    for (const n of names()) if (n.endsWith(".tmp")) fs.unlinkSync(path.join(hookDir, n));

    fs.unlinkSync(`${hook}.earlier`);
    fs.writeFileSync(hook, earlier, { mode: 0o755 });
    replace(exchangeFiles);
    expect(fs.readFileSync(hook, "utf8")).toContain("_refs()");
    expect(fs.readFileSync(`${hook}.earlier`, "utf8")).toBe(earlier);
    expect(names()).toEqual(["pre-push", "pre-push.earlier"]);
  });

  // Regression: install returned early on ANY hook carrying the managed marker,
  // so the only writer was unreachable once a hook existed. Every fix to the
  // wrapper — including the `printf x` fail-open fix of v1.64.0.0 — stopped at
  // repos that had never had the hook. The pre-existing newline test above
  // cannot catch this: it installs into a repo with no prior managed hook, which
  // is the one case that was never broken.
  test("a stale managed hook is rewritten, and the refresh delivers the newline fix", () => {
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "pre-push");

    // The v1.63-era wrapper, verbatim: same marker, `$(cat)` with no sentinel.
    fs.writeFileSync(
      hook,
      [
        "#!/usr/bin/env bash",
        "# gstack-redact pre-push (managed)",
        "set -euo pipefail",
        '_input="$(cat)"',
        '_local="$(git rev-parse --git-path hooks/pre-push.local)"',
        'if [ -x "$_local" ]; then',
        `  printf '%s' "$_input" | "$_local" "$@" || exit $?`,
        "fi",
        `printf '%s' "$_input" | bun ${JSON.stringify(PREPUSH)} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    // A chained local hook of the shape the old wrapper starved: a bare
    // `while read`, which never enters its body without a trailing newline.
    const seen = path.join(repo, "seen.txt");
    fs.writeFileSync(
      path.join(hookDir, "pre-push.local"),
      `#!/usr/bin/env bash\nwhile read -r a _b _c _d; do echo "$a" >> ${JSON.stringify(seen)}; done\nexit 0\n`,
      { mode: 0o755 },
    );

    const r = spawnSync("bun", [REDACT, "install-prepush-hook"], {
      timeout: 30_000,
      cwd: repo,
      encoding: "utf8",
      env: gitEnv(),
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("refreshed stale managed pre-push hook");
    expect(fs.readFileSync(hook, "utf8")).toContain("printf x");

    // The chained hook is the user's; a refresh must not rename or rewrite it.
    expect(fs.readFileSync(path.join(hookDir, "pre-push.local"), "utf8")).toContain("while read");

    // Behavioural half: the refreshed wrapper actually feeds the final ref line.
    const sha = "c".repeat(40);
    const run = spawnSync("bash", [hook], {
      timeout: 30_000,
      cwd: repo,
      input: Buffer.from(`refs/heads/main ${sha} refs/heads/main ${ZERO}\n`),
      encoding: "utf8",
      env: gitEnv({ GSTACK_REDACT_PREPUSH: "skip", GSTACK_HOME: stateHome }),
    });
    expect(run.status).toBe(0);
    expect(fs.readFileSync(path.join(stateHome, "security", "prepush-skip.jsonl"), "utf8")).toContain("env-skip");
    expect(fs.readFileSync(seen, "utf8").trim()).toBe("refs/heads/main");
  });

  test("install stays idempotent: an up-to-date managed hook is not rewritten", () => {
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "pre-push");

    spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, env: gitEnv() });
    const first = fs.readFileSync(hook, "utf8");
    const stamp = fs.statSync(hook).mtimeMs;

    const again = spawnSync("bun", [REDACT, "install-prepush-hook"], {
      cwd: repo,
      encoding: "utf8",
      env: gitEnv(),
    });
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("already installed");
    expect(again.stdout).not.toContain("refreshed");
    expect(fs.readFileSync(hook, "utf8")).toBe(first);
    expect(fs.statSync(hook).mtimeMs).toBe(stamp);
  });

  test("uninstall restores the chained original", () => {
    const hookDir = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    fs.writeFileSync(path.join(hookDir, "pre-push"), "#!/usr/bin/env bash\necho mine\n", {
      mode: 0o755,
    });
    spawnSync("bun", [REDACT, "install-prepush-hook"], { cwd: repo, timeout: 30_000, env: gitEnv() });
    spawnSync("bun", [REDACT, "uninstall-prepush-hook"], { cwd: repo, timeout: 30_000, env: gitEnv() });
    const restored = fs.readFileSync(path.join(hookDir, "pre-push"), "utf8");
    expect(restored).toContain("echo mine");
    expect(restored).not.toContain("managed");
  });
});

describe("base resolution when the default branch is neither main nor master", () => {
  test("a new branch scans its own commits, not the whole repository", () => {
    // The remote's default branch is `trunk` and origin/HEAD is unset, so
    // defaultRemoteBranch() falls through to `origin/main` — a ref that does
    // not exist — and merge-base fails. The EMPTY_TREE fallback then treats the
    // WHOLE repository as added lines, re-scanning history that is already on
    // the remote. Two consequences, both bad: a secret long since pushed gets
    // re-reported as if this push introduced it, and on any real repository the
    // input blows past the engine's byte cap, so `engine.input_too_large`
    // blocks the push having scanned NOTHING — the "scans more, never less"
    // fallback inverting into "scans nothing".
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "prepush-remote-"));
    spawnSync("git", ["init", "-q", "--bare", "-b", "trunk", bare], { timeout: 30_000, env: gitEnv() });

    git(["branch", "-M", "trunk"]);
    const old = commit("legacy.txt", FAKE_AWS_KEY + "\n", "secret already on the remote");
    git(["remote", "add", "origin", bare]);
    git(["push", "-q", "origin", "trunk"]);

    // The remote HAS the old commit, and the default-branch guess is unresolvable.
    expect(git(["rev-parse", "origin/trunk"])).toBe(old);
    expect(git(["rev-parse", "--verify", "origin/main"])).toBe("");
    expect(git(["symbolic-ref", "refs/remotes/origin/HEAD"])).toBe("");

    git(["checkout", "-q", "-b", "feat"]);
    const head = commit("feature.txt", "totally clean\n", "clean feature commit");

    const { code, stderr } = runHook(`refs/heads/feat ${head} refs/heads/feat ${ZERO}\n`);
    fs.rmSync(bare, { recursive: true, force: true });

    // The only NEW content is a clean file. The already-pushed secret must not
    // be attributed to this push.
    expect(stderr).not.toContain("aws.access_key");
    expect(code).toBe(0);
  });

  test("a genuinely new repository with no remote refs still scans everything", () => {
    // Nothing is on any remote, so every commit IS new content: scanning the
    // full history is correct here. The narrowing must not open a hole in the
    // case the EMPTY_TREE fallback exists for.
    const head = commit("secrets.txt", FAKE_AWS_KEY + "\n", "secret in a fresh repo");
    const { code, stderr } = runHook(`refs/heads/feat ${head} refs/heads/feat ${ZERO}\n`);
    expect(code).toBe(1);
    expect(stderr).toContain("aws.access_key");
  });
});

describe("diff-extraction bypasses (#2498, minimal reimplementation)", () => {
  test("a diff.external driver cannot blank the scanned diff", () => {
    // With diff.external set, plain `git diff` emits the driver's output —
    // typically zero '+' lines — so an unhardened scanner reads an empty diff
    // and allows a push full of secrets. --no-ext-diff must neutralize it.
    const head = commit("leak.txt", FAKE_AWS_KEY + "\n", "secret behind ext driver");
    git(["config", "diff.external", "/usr/bin/true"]);
    const { code, stderr } = runHook(`refs/heads/feat ${head} refs/heads/feat ${ZERO}\n`);
    git(["config", "--unset", "diff.external"]);
    expect(code).toBe(1);
    expect(stderr).toContain("aws.access_key");
  });

  test("an added content line starting with ++ is still scanned", () => {
    // Content "++AKIA…" renders in the diff as "+++AKIA…", which a blanket
    // startsWith('+++') header skip silently dropped from the scan.
    const head = commit("notes.txt", "++" + FAKE_AWS_KEY + "\n", "content line looks like a header");
    const { code, stderr } = runHook(`refs/heads/feat ${head} refs/heads/feat ${ZERO}\n`);
    expect(code).toBe(1);
    expect(stderr).toContain("aws.access_key");
  });

  test("an unparseable pre-push ref line fails closed", () => {
    commit("ok.txt", "clean\n", "clean commit");
    const { code, stderr } = runHook(`refs/heads/feat not-a-sha\n`);
    expect(code).toBe(1);
    expect(stderr).toContain("could not parse");
  });
});

describe("#3048: the pushed diff is scanned per file, so TS/JSX source syntax is not a secret", () => {
  const mediums = (stderr: string): number => Number(/(\d+) MEDIUM finding/.exec(stderr)?.[1] ?? 0);
  test("a TS parameter type and a JSX expression raise nothing; the same shape in YAML still does", () => {
    const base = git(["rev-parse", "HEAD"]);
    for (const [file, content] of [
      ["src/coach.ts", "export function issue(\n  session: SessionState,\n): void {}\n"],
      ["src/Turn.tsx", "<Row key={turn.requestId + turn.role} />\n"],
    ] as const) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), content);
      git(["add", file]);
    }
    git(["commit", "-q", "-m", "ts"]);
    const tsHead = git(["rev-parse", "HEAD"]);
    expect(mediums(runHook(`refs/heads/main ${tsHead} refs/heads/main ${base}\n`).stderr)).toBe(0);
    fs.mkdirSync(path.join(repo, "deploy"), { recursive: true });
    fs.writeFileSync(path.join(repo, "deploy", "values.yaml"), "  session: SessionState,\n");
    git(["add", "deploy/values.yaml"]);
    git(["commit", "-q", "-m", "yaml"]);
    const yamlHead = git(["rev-parse", "HEAD"]);
    expect(mediums(runHook(`refs/heads/main ${yamlHead} refs/heads/main ${tsHead}\n`).stderr)).toBe(1);
  });
  // #3630: the hook sees added lines alone, so a Python line added inside an existing """ block has no opener in view;
  // Dart and Python lines are scanned without their path and still warn.
  test("a line added inside an existing Python triple-quoted block still warns", () => {
    fs.writeFileSync(path.join(repo, "settings.py"), 'CONFIG = """\nhost: db\n"""\n');
    git(["add", "settings.py"]);
    git(["commit", "-q", "-m", "base"]);
    const base = git(["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(repo, "settings.py"), 'CONFIG = """\nhost: db\npassword: VelvetRiverOrbitSunset\n"""\n');
    git(["add", "settings.py"]);
    git(["commit", "-q", "-m", "secret"]);
    expect(mediums(runHook(`refs/heads/main ${git(["rev-parse", "HEAD"])} refs/heads/main ${base}\n`).stderr)).toBe(1);
  });
});

// GST-2195 (GSTA-461 item 5): a file git calls binary printed "Binary files differ" and no added lines, so
// a token behind a NUL byte, a -diff attribute or UTF-16 text pushed with the hook green.
describe("files git calls binary are scanned (GST-2195)", () => {
  test("a token behind a NUL byte, a -diff attribute the push adds, or UTF-16 blocks like plain text", () => {
    const base = git(["rev-parse", "HEAD"]);
    const shapes: Array<[string, Record<string, string | Buffer>]> = [
      ["plain", { "plain.txt": `token ${FAKE_PAT}\n` }],
      ["nul", { "nul.txt": `\0token ${FAKE_PAT}\n` }],
      ["-diff", { ".gitattributes": "*.jsonl -diff\n", "out.jsonl": `{"token":"${FAKE_PAT}"}\n` }],
      ["utf-16le", { "le.txt": utf16(`token ${FAKE_PAT}\r\n`) }],
      ["utf-16be", { "be.txt": utf16(`token ${FAKE_PAT}\n`, true) }],
    ];
    const results = shapes.map(([shape, files]) => {
      git(["reset", "-q", "--hard", base]);
      const head = commitFiles(files, shape);
      const { code, stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
      return { shape, code, pat: stderr.includes("github.pat") };
    });
    expect(results).toEqual(shapes.map(([shape]) => ({ shape, code: 1, pat: true })));
  });

  test("a token added to an existing binary file blocks; the bytes already there are not rescanned", () => {
    const png = fs.readFileSync(path.resolve(import.meta.dir, "..", "extension", "icons", "icon-16.png"));
    const base = commitFiles({ "icon.png": Buffer.concat([png, Buffer.from(`\n${FAKE_PAT}\n`)]) }, "png with token");
    const head = commitFiles({ "icon.png": Buffer.concat([png, Buffer.from(`\n${FAKE_PAT}\nmore\n`)]) }, "touch png");
    expect(runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`).code).toBe(0);
    const leak = commitFiles({ "icon.png": Buffer.concat([png, Buffer.from(`\n${FAKE_PAT}\nmore\n\0${FAKE_PAT.replace("Zq8", "Yr7")}\n`)]) }, "second token");
    const { code, stderr } = runHook(`refs/heads/main ${leak} refs/heads/main ${head}\n`);
    expect({ code, pat: stderr.includes("github.pat") }).toEqual({ code: 1, pat: true });
  });

  test("an AWS secret key on the line under its keyword blocks in UTF-16LE and UTF-16BE like plain text (GST-2261)", () => {
    const base = git(["rev-parse", "HEAD"]);
    const pair = `aws_secret_access_key:\n  ${["Zq3Xn7P2Lm4Rt8Wv", "Bc5Df6Gh7Jk8Lm9Np0Qr1St2"].join("")}\n`;
    const shapes: Array<[string, string | Buffer]> = [["plain", pair], ["utf-16le", utf16(pair)], ["utf-16be", utf16(pair, true)]];
    const results = shapes.map(([shape, content]) => {
      git(["reset", "-q", "--hard", base]);
      const head = commitFiles({ "creds.yml": content }, shape);
      const { code, stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
      return { shape, code, aws: stderr.includes("aws.secret_key") };
    });
    expect(results).toEqual(shapes.map(([shape]) => ({ shape, code: 1, aws: true })));
  });

  test("a plain token in a binary file that also holds UTF-16 text is listed once (GST-2261)", () => {
    const base = git(["rev-parse", "HEAD"]);
    const head = commitFiles({ "mixed.bin": Buffer.concat([Buffer.from(`token ${FAKE_PAT}\n`), utf16("hello world\n")]) }, "mixed binary");
    const { code, stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
    expect({ code, listed: stderr.split("\n").filter((l) => l.includes("github.pat")).length }).toEqual({ code: 1, listed: 1 });
  });

  test("an allowlisted token in one file whose name git quotes does not hide another token at the same spot in a second such file (GST-2261)", () => {
    const base = git(["rev-parse", "HEAD"]);
    const other = ["ghp", "Xv7Nc4Rt9Wy1Kp6Hd3Fs5Gb0Jx8Ue2Zq8Lm2"].join("_");
    const head = commitFiles({ "café-1.txt": `token: ${FAKE_PAT}\n`, "café-2.txt": `token: ${other}\n`, ".gstack-redact-allowlist": `${FAKE_PAT}\n` }, "quoted names");
    const { code, stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
    git(["reset", "-q", "--hard", base]);
    expect({ code, blocked: stderr.includes("BLOCKED") }).toEqual({ code: 1, blocked: true });
  });

  test("a plain-byte AWS key before its UTF-16LE keyword on one line blocks like main (GST-2261)", () => {
    const base = git(["rev-parse", "HEAD"]);
    const mixed = Buffer.concat([Buffer.from(`\0x\0${["Zq3Xn7P2Lm4Rt8Wv", "Bc5Df6Gh7Jk8Lm9Np0Qr1St2"].join("")}\0y\0 `, "latin1"), Buffer.from("aws_secret_access_key:", "utf16le"), Buffer.from("\n")]);
    const head = commitFiles({ "mixed.bin": mixed }, "mixed");
    const { code, stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
    expect({ code, aws: stderr.includes("aws.secret_key") }).toEqual({ code: 1, aws: true });
  });

  test("deleting a 70 MiB binary pushes clean, and adding one still blocks on the 64 MiB diff limit (GST-2261)", () => {
    const base = git(["rev-parse", "HEAD"]);
    const big = commitFiles({ "big.bin": Buffer.alloc(70 * 1024 * 1024) }, "add big binary");
    const added = runHook(`refs/heads/main ${big} refs/heads/main ${base}\n`);
    expect({ code: added.code, overflow: added.stderr.includes("killed/overflow") }).toEqual({ code: 1, overflow: true });
    git(["rm", "-q", "big.bin"]);
    git(["commit", "-q", "-m", "drop big binary"]);
    const dropped = git(["rev-parse", "HEAD"]);
    expect(runHook(`refs/heads/main ${dropped} refs/heads/main ${big}\n`)).toEqual({ code: 0, stderr: "" });
  });

  test("the real binary assets this repo stores push clean", () => {
    const root = path.resolve(import.meta.dir, "..");
    const assets = spawnSync("git", ["ls-files", "--eol"], { cwd: root, encoding: "utf8", timeout: 30_000 }).stdout.split("\n").filter((l) => l.startsWith("i/-text")).map((l) => l.split("\t").pop()!);
    expect(assets.length).toBeGreaterThanOrEqual(10);
    const base = git(["rev-parse", "HEAD"]);
    const head = commitFiles(Object.fromEntries(assets.map((rel) => [rel, fs.readFileSync(path.join(root, rel))])), "assets");
    const { code, stderr } = runHook(`refs/heads/main ${head} refs/heads/main ${base}\n`);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  });
});
