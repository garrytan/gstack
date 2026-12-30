/**
 * Unit tests for bin/gstack-memory-ingest.ts (Lane A).
 *
 * Covers the unit-testable internals: parseTranscriptJsonl (Codex + Claude Code +
 * truncated last line), buildTranscriptPage / buildArtifactPage shape, repoSlug,
 * dateOnly, fileChangedSinceState mtime+sha logic, state file load/save with
 * schema_version backup-on-mismatch.
 *
 * E2E coverage (full --probe / --bulk on real ~/.claude/projects) lives in
 * test/skill-e2e-memory-ingest.test.ts (Lane F).
 *
 * Strategy: we re-import the module under test through bun's runtime and shell
 * out to it for end-to-end mode tests; for the pure helpers, we re-import the
 * source file via dynamic import.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync, statSync, chmodSync, readdirSync, symlinkSync, utimesSync, copyFileSync, realpathSync, renameSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join } from "path";
import { spawnSync } from "child_process";
import { createHash, randomBytes } from "crypto";

const SCRIPT = join(import.meta.dir, "..", "bin", "gstack-memory-ingest.ts");

describe("requested secret scanning at the import boundary", () => {
  let home: string;
  let bin: string;
  let env: Record<string, string>;
  const realScanner = process.env.GSTACK_TEST_GITLEAKS;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "gstack-scan-")));
    bin = join(home, "bin");
    mkdirSync(bin);
    mkdirSync(join(home, "tmp"));
    env = {
      HOME: home, GSTACK_HOME: join(home, ".gstack"),
      PATH: `${bin}:/usr/bin:/bin`, TMPDIR: join(home, "tmp"),
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    };
    writeFileSync(join(bin, "gbrain"), `#!${process.execPath}
import { appendFileSync, cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync, realpathSync, statSync, utimesSync } from 'fs';
import { join, relative } from 'path';
import { spawnSync } from 'child_process';
const args = process.argv.slice(2);
if (process.env.LIMIT_STAGE_WRITES === '1') {
  const reset = spawnSync('/usr/bin/prlimit', ['--pid', String(process.pid), '--fsize=unlimited:unlimited'], { timeout: 10000 });
  if (reset.status !== 0) process.exit(2);
}
if (args[0] === '--help') console.log('  import <dir>');
else if (args[0] === 'doctor') console.log(JSON.stringify({ engine: 'pglite' }));
else if (args[0] === 'sources' && args[1] === 'list') console.log(JSON.stringify({ sources: [{ id: 'gstack-transcripts-unattributed', federated: false }] }));
else if (args[0] === 'import') {
  appendFileSync(join(process.env.HOME, 'imports'), 'import\\n');
  const files = [];
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.md')) files.push({ path: relative(args[1], path), body: readFileSync(path, 'utf8') });
    }
  }
  walk(args[1]);
  // One import per gbrain source (A4): pages of one ingest run accumulate;
  // a new run (different parent pid) starts a fresh list.
  const log = join(process.env.HOME, 'imported.json');
  const owner = join(process.env.HOME, 'imported.ppid');
  let prior = [];
  try { if (readFileSync(owner, 'utf8') === String(process.ppid)) prior = JSON.parse(readFileSync(log, 'utf8')); } catch {}
  writeFileSync(owner, String(process.ppid));
  writeFileSync(log, JSON.stringify([...prior, ...files]));
  if (process.env.SNAPSHOT_STAGE) {
    if (!process.env.SNAPSHOT_STAGE.startsWith(process.env.GSTACK_HOME + '/.staging-ingest-')) process.exit(2);
    cpSync(args[1], process.env.SNAPSHOT_STAGE, { recursive: true });
  }
  if (process.env.APPEND_DURING_IMPORT) {
    const path = realpathSync(process.env.APPEND_DURING_IMPORT);
    if (!path.startsWith(process.env.HOME + '/')) process.exit(2);
    const before = statSync(path);
    appendFileSync(path, process.env.APPEND_RECORD);
    if (process.env.RESTORE_MTIME === '1') utimesSync(path, before.atime, before.mtime);
  }
  if (process.env.REJECT_IMPORT === '1') process.exit(1);
  console.log(JSON.stringify({ status: 'ok', imported: process.env.UNDERCOUNT_IMPORT === '1' ? 0 : files.length, skipped: 0, errors: 0, total_files: files.length }));
}
`, { mode: 0o700 });
  });

  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function source(text = "ordinary conversation"): string {
    const stamp = new Date().toISOString();
    const dir = join(home, ".codex", "sessions", ...stamp.slice(0, 10).split("-"));
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `rollout-${randomBytes(4).toString("hex")}.jsonl`);
    writeFileSync(path, [
      { type: "session_meta", timestamp: stamp, payload: { id: basename(path), cwd: home } },
      { type: "response_item", timestamp: stamp, payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return path;
  }

  function scanner(mode: string): void {
    if (mode === "real") {
      copyFileSync(realScanner!, join(bin, "gitleaks"));
      chmodSync(join(bin, "gitleaks"), 0o700);
      return;
    }
    writeFileSync(join(bin, "gitleaks"), `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync, statSync, rmSync, realpathSync, utimesSync } from 'fs';
import { dirname, join, relative, isAbsolute } from 'path';
import { spawnSync } from 'child_process';
const args = process.argv.slice(2);
if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
const input = args[args.indexOf('--source') + 1];
const report = args[args.indexOf('--report-path') + 1];
const mode = ${JSON.stringify(mode)};
const rel = relative(process.env.HOME, report);
if (report !== '/dev/stdout' && (isAbsolute(rel) || rel.startsWith('..'))) process.exit(2);
appendFileSync(join(process.env.HOME, 'scans'), JSON.stringify({ input, report, body: readFileSync(input, 'utf8'), inputMode: statSync(input).mode & 511, dirMode: statSync(dirname(report)).mode & 511, reportMode: statSync(report).mode & 511 }) + '\\n');
if (mode === 'error') process.exit(2);
if (mode === 'timeout') {
  writeFileSync(join(process.env.HOME, 'scanner.pid'), String(process.pid));
  Bun.sleepSync(2000);
  writeFileSync(join(process.env.HOME, 'scanner-late'), 'late scanner work');
}
if (process.env.APPEND_DURING_SCAN) {
  const path = realpathSync(process.env.APPEND_DURING_SCAN);
  if (!path.startsWith(process.env.HOME + '/')) process.exit(2);
  const before = statSync(path);
  appendFileSync(path, process.env.APPEND_RECORD);
  if (process.env.RESTORE_MTIME === '1') utimesSync(path, before.atime, before.mtime);
}
function emit(text) { if (report === '/dev/stdout') process.stdout.write(text); else writeFileSync(report, text); }
if (mode === 'malformed') emit('{');
else if (mode === 'empty') emit('');
else if (mode === 'null') emit('null');
else if (mode === 'invalid-finding') emit('[{}]');
else if (mode === 'overflow') emit('[]' + ' '.repeat(16 * 1024 * 1024 - 1));
else if (mode === 'ceiling') emit('[]' + ' '.repeat(16 * 1024 * 1024 - 2));
else if (mode === 'missing-report') { if (report === '/dev/stdout') process.exit(2); rmSync(report); }
else {
  const dirty = readFileSync(input, 'utf8').includes('UNSAFE="synthetic"');
  emit(dirty ? JSON.stringify([{ RuleID: 'fixture', Description: 'synthetic marker', StartLine: 1, Secret: 'synthetic' }]) : '[]');
}
if (process.env.LIMIT_STAGE_WRITES === '1') {
  const limit = spawnSync('/usr/bin/prlimit', ['--pid', String(process.ppid), '--fsize=2048:unlimited'], { timeout: 10000 });
  if (limit.status !== 0) process.exit(2);
}
`, { mode: 0o700 });
  }

  function run(args: string[] = [], timeout = 30000, preload?: string) {
    const argv = [...(preload ? ["--preload", preload] : []), SCRIPT, "--include-unattributed", "--sources", "transcript", ...args];
    const limited = env.LIMIT_STAGE_WRITES === "1";
    const r = spawnSync(limited ? "/bin/bash" : process.execPath,
      limited ? ["-c", 'trap "" XFSZ; exec "$@"', "f3-limit", process.execPath, ...argv] : argv, {
      env, cwd: home, encoding: "utf8", timeout,
    });
    expect(r.error).toBeUndefined();
    return { stdout: r.stdout || "", stderr: r.stderr || "", status: r.status };
  }

  function sessions(): Record<string, unknown> {
    const state = join(env.GSTACK_HOME, ".transcript-ingest-state.json");
    return existsSync(state) ? JSON.parse(readFileSync(state, "utf8")).sessions : {};
  }

  function imported(): Array<{ path: string; body: string }> {
    const path = join(home, "imported.json");
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
  }

  function resume(body: string, sourcePath?: string): string {
    const dir = join(env.GSTACK_HOME, ".staging-ingest-fixture-src-default");
    mkdirSync(join(dir, "nested"), { recursive: true });
    writeFileSync(join(dir, ".gstack-staging"), "fixture");
    let path = join(dir, "nested", "extra.md");
    if (sourcePath) {
      const meta = JSON.parse(readFileSync(sourcePath, "utf8").split("\n")[0]);
      path = join(dir, "transcripts", "codex", "_unattributed", `${meta.timestamp.slice(0, 10)}-${meta.payload.id.slice(0, 12)}.md`);
      mkdirSync(dirname(path), { recursive: true });
    }
    writeFileSync(path, body);
    env.GSTACK_INGEST_RESUME_DIR = dir;
    return dir;
  }

  function interruptedStage(): string {
    const dir = join(env.GSTACK_HOME, ".staging-ingest-interrupted-src-default");
    env.SNAPSHOT_STAGE = dir;
    env.REJECT_IMPORT = "1";
    expect(run(["--scan-secrets"]).status).toBe(1);
    expect(existsSync(dir)).toBe(true);
    expect(sessions()).toEqual({});
    delete env.SNAPSHOT_STAGE;
    delete env.REJECT_IMPORT;
    env.GSTACK_INGEST_RESUME_DIR = dir;
    return dir;
  }

  // A4: unattributed transcripts never enter the publishable remote-http
  // staging, so remote-http cases use a transcript from a repository.
  function attributed(path: string): string {
    const repo = join(home, "remote-repo");
    if (!existsSync(repo)) {
      expect(spawnSync("git", ["init", "-q", repo], { env, cwd: home, timeout: 10000 }).status).toBe(0);
      expect(spawnSync("git", ["-C", repo, "remote", "add", "origin", "https://example.com/remote.git"], { env, cwd: home, timeout: 10000 }).status).toBe(0);
    }
    const records = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    records[0].payload.cwd = repo;
    writeFileSync(path, records.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return path;
  }

  function appendRecord(): string {
    return JSON.stringify({ type: "response_item", timestamp: new Date().toISOString(), payload: {
      type: "message", role: "user", content: [{ type: "input_text", text: "late ordinary update" }],
    } }) + "\n";
  }

  describe("snapshot-bound requested scans", () => {
    for (const rejected of [false, true]) {
      it(`accounts only saved pages on interrupted resume (rejected source: ${rejected})`, () => {
        scanner("clean");
        const bad = rejected ? source('UNSAFE="synthetic"') : undefined;
        const clean = source();
        const dir = interruptedStage();
        expect(imported()).toHaveLength(1);
        const result = run(["--scan-secrets"]);
        expect(result.status).toBe(0);
        expect(imported()).toHaveLength(1);
        expect(sessions()[clean]).toBeDefined();
        if (bad) expect(sessions()[bad]).toBeUndefined();
        expect(existsSync(dir)).toBe(false);
        delete env.GSTACK_INGEST_RESUME_DIR;
        rmSync(join(home, "imported.json"));
        const retry = run(["--scan-secrets"]);
        expect(retry.status).toBe(0);
        expect(imported()).toEqual([]);
        if (bad) expect(retry.stdout).toMatch(/skipped \(secret-scan\):\s+1/);
      });
    }

    it("resumes the saved page after a first Git call that took over five seconds", () => {
      scanner("clean");
      const git = Bun.which("git")!;
      writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ ! -e "$HOME/git-called" ]; then : > "$HOME/git-called"; sleep 5.5; fi\nexec "${git}" "$@"\n`, { mode: 0o700 });
      const path = source();
      interruptedStage();
      expect(existsSync(join(home, "git-called"))).toBe(true);
      expect(run(["--scan-secrets"]).status).toBe(0);
      expect(sessions()[path]).toBeDefined();
    }, 60_000);

    it("refuses genuine resumed under-accounting without discarding the saved stage", () => {
      scanner("clean");
      const path = source();
      const dir = interruptedStage();
      env.UNDERCOUNT_IMPORT = "1";
      const result = run(["--scan-secrets"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("accounted for 0 of 1 staged page(s)");
      expect(sessions()[path]).toBeUndefined();
      expect(existsSync(dir)).toBe(true);
      delete env.UNDERCOUNT_IMPORT;
      expect(run(["--scan-secrets"]).status).toBe(0);
      expect(sessions()[path]).toBeDefined();
    });

    it("keeps an empty owned stage recoverable and never stamps an unstaged source", () => {
      scanner("clean");
      const path = source();
      const dir = resume("placeholder", path);
      for (const file of readdirSync(dir, { recursive: true })) {
        if (String(file).endsWith(".md")) rmSync(join(dir, String(file)));
      }
      expect(run(["--scan-secrets"]).status).toBe(1);
      expect(sessions()[path]).toBeUndefined();
      expect(imported()).toEqual([]);
      expect(existsSync(dir)).toBe(true);
    });

    it("retains a saved page without importing or stamping a removed source", () => {
      scanner("clean");
      const path = source();
      const dir = interruptedStage();
      rmSync(path);
      rmSync(join(home, "imported.json"));
      expect(run(["--scan-secrets"]).status).toBe(0);
      expect(imported()).toEqual([]);
      expect(sessions()).toEqual({});
      expect(existsSync(dir)).toBe(true);
    });

    it("retains the saved stage when current policy filters every source", () => {
      scanner("clean");
      source();
      const dir = interruptedStage();
      const policy = spawnSync(join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy"), ["set", "_unattributed", "deny"], {
        env, cwd: home, encoding: "utf8", timeout: 10000,
      });
      expect(policy.status).toBe(0);
      rmSync(join(home, "imported.json"));
      expect(run(["--scan-secrets"]).status).toBe(0);
      expect(imported()).toEqual([]);
      expect(sessions()).toEqual({});
      expect(existsSync(dir)).toBe(true);
    });

    for (const tier of ["deny", "read-only"]) {
      for (const scanned of [false, true]) {
        it(`refuses a saved ${tier} page in a mixed-policy ${scanned ? "scanned" : "default"} resume`, () => {
          scanner("clean");
          const denied = source("denied source ordinary text");
          const allowed = source("allowed source ordinary text");
          const repo = join(home, "allowed-repo");
          mkdirSync(repo);
          expect(spawnSync("git", ["init", "-q", repo], { env, cwd: home, timeout: 10000 }).status).toBe(0);
          expect(spawnSync("git", ["-C", repo, "remote", "add", "origin", "https://example.com/allowed.git"], { env, cwd: home, timeout: 10000 }).status).toBe(0);
          const records = readFileSync(allowed, "utf8").trim().split("\n").map((line) => JSON.parse(line));
          records[0].payload.cwd = repo;
          writeFileSync(allowed, records.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
          const dir = interruptedStage();
          expect(imported()).toHaveLength(2);
          // A4: the two pages import into two sources, so the interrupted run
          // made one (failed) import per source.
          const importsBefore = readFileSync(join(home, "imports"), "utf8");
          const policy = spawnSync(join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy"), ["set", "_unattributed", tier], {
            env, cwd: home, encoding: "utf8", timeout: 10000,
          });
          expect(policy.status).toBe(0);
          rmSync(join(home, "imported.json"));
          const result = run(scanned ? ["--scan-secrets"] : []);
          expect(result.status).toBe(1);
          expect(result.stderr).toContain("[repo policy] staged page is not a current permitted source");
          expect(result.stderr).toContain("resumed import refused");
          expect(imported()).toEqual([]);
          expect(readFileSync(join(home, "imports"), "utf8")).toBe(importsBefore);
          expect(sessions()).toEqual({});
          expect(existsSync(dir)).toBe(true);
          delete env.GSTACK_INGEST_RESUME_DIR;
          expect(run(scanned ? ["--scan-secrets"] : []).status).toBe(0);
          expect(imported().map((p) => p.body).join("\n")).toContain("allowed source ordinary text");
          expect(imported().map((p) => p.body).join("\n")).not.toContain("denied source ordinary text");
          expect(sessions()[allowed]).toBeDefined();
          expect(sessions()[denied]).toBeUndefined();
        });
      }
    }

    for (const scanned of [false, true]) {
      it(`rejects extra staged pages with a policy store in ${scanned ? "scanned" : "default"} resume`, () => {
        scanner("clean");
        const path = source();
        const dir = interruptedStage();
        const policy = spawnSync(join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy"), ["set", "_unattributed", "read-write"], {
          env, cwd: home, encoding: "utf8", timeout: 10000,
        });
        expect(policy.status).toBe(0);
        mkdirSync(join(dir, "nested"));
        writeFileSync(join(dir, "nested", "extra.md"), "unexpected ordinary content");
        rmSync(join(home, "imported.json"));
        const result = run(scanned ? ["--scan-secrets"] : []);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("[repo policy] staged page is not a current permitted source");
        expect(imported()).toEqual([]);
        expect(sessions()[path]).toBeUndefined();
        expect(existsSync(dir)).toBe(true);
        rmSync(join(dir, "nested", "extra.md"));
        expect(run(scanned ? ["--scan-secrets"] : []).status).toBe(0);
        expect(imported()).toHaveLength(1);
        expect(sessions()[path]).toBeDefined();
      });
    }

    for (const scanned of [false, true]) {
      it(`rejects a changed source with a policy store in ${scanned ? "scanned" : "default"} resume`, () => {
        scanner("clean");
        const path = source();
        const dir = interruptedStage();
        const policy = spawnSync(join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy"), ["set", "_unattributed", "read-write"], {
          env, cwd: home, encoding: "utf8", timeout: 10000,
        });
        expect(policy.status).toBe(0);
        writeFileSync(path, readFileSync(path, "utf8") + appendRecord());
        rmSync(join(home, "imported.json"));
        const result = run(scanned ? ["--scan-secrets"] : []);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("[repo policy] staged page is not a current permitted source");
        expect(imported()).toEqual([]);
        expect(sessions()[path]).toBeUndefined();
        expect(existsSync(dir)).toBe(true);
      });
    }

    it("refuses an unreadable policy store before importing a saved stage", () => {
      scanner("clean");
      const path = source();
      const dir = interruptedStage();
      writeFileSync(join(env.GSTACK_HOME, "gbrain-repo-policy.json"), "not valid JSON");
      rmSync(join(home, "imported.json"));
      const result = run();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("repo policy store exists but");
      expect(imported()).toEqual([]);
      expect(sessions()[path]).toBeUndefined();
      expect(existsSync(dir)).toBe(true);
    });

    for (const resumed of [false, true]) {
      it(`does not stamp an append during ${resumed ? "resumed" : "fresh"} import`, () => {
        scanner("clean");
        const path = source();
        const time = new Date(Math.floor(Date.now() / 1000) * 1000);
        utimesSync(path, time, time);
        const dir = resumed ? interruptedStage() : undefined;
        env.APPEND_DURING_IMPORT = path;
        env.APPEND_RECORD = appendRecord();
        env.RESTORE_MTIME = "1";
        expect(run(["--scan-secrets"]).status).toBe(0);
        expect(statSync(path).mtimeMs).toBe(time.getTime());
        expect(imported().every((page) => !page.body.includes("late ordinary update"))).toBe(true);
        expect(sessions()[path]).toBeUndefined();
        if (dir) expect(existsSync(dir)).toBe(true);
        delete env.APPEND_DURING_IMPORT;
        delete env.GSTACK_INGEST_RESUME_DIR;
        expect(run(["--scan-secrets"]).status).toBe(0);
        expect(imported()[0].body).toContain("late ordinary update");
        expect(sessions()[path]).toMatchObject({
          mtime_ns: time.getTime() * 1e6,
          sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
        });
      });
    }

    it("does not stamp an append during the remote-http scan", () => {
      scanner("clean");
      const path = attributed(source());
      writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { gbrain: { type: "http", url: "http://fixture.invalid/mcp" } } }));
      env.APPEND_DURING_SCAN = path;
      env.APPEND_RECORD = appendRecord();
      expect(run(["--scan-secrets"]).status).toBe(0);
      expect(sessions()[path]).toBeUndefined();
      expect(imported()).toEqual([]);
      delete env.APPEND_DURING_SCAN;
      expect(run(["--scan-secrets"]).status).toBe(0);
      expect(sessions()[path]).toBeDefined();
    });

    it("--no-write leaves state untouched, so the next real run imports every eligible page (A9)", () => {
      scanner("clean");
      const first = source("first conversation");
      const second = source("second conversation");
      const statePath = join(env.GSTACK_HOME, ".transcript-ingest-state.json");
      const dry = run(["--no-write"]);
      expect(dry.status).toBe(0);
      expect(existsSync(statePath)).toBe(false);
      expect(dry.stderr).toContain("--no-write: 2 page(s) would be imported");
      expect(imported()).toEqual([]);
      expect(run(["--no-write", "--scan-secrets"]).status).toBe(0);
      expect(existsSync(statePath)).toBe(false);
      expect(run([]).status).toBe(0);
      expect(imported()).toHaveLength(2);
      expect(Object.keys(sessions()).sort()).toEqual([first, second].sort());
      const before = readFileSync(statePath, "utf8");
      source("third conversation");
      expect(run(["--no-write"]).status).toBe(0);
      expect(readFileSync(statePath, "utf8")).toBe(before);
    });

    for (const remote of [false, true]) {
      it(`never stamps a page that failed to stage (remote-http: ${remote})`, () => {
        scanner("clean");
        if (remote) writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { gbrain: { type: "http", url: "http://fixture.invalid/mcp" } } }));
        const dir = join(env.GSTACK_HOME, "projects", "demo", "ceo-plans");
        mkdirSync(dir, { recursive: true });
        const path = join(dir, `${"p".repeat(245)}.md`);
        writeFileSync(path, "ordinary artifact content");
        const result = run(["--scan-secrets", "--sources", "ceo-plan"]);
        expect(result.stderr).toContain("[stage-error]");
        expect(result.stdout).toMatch(/failed:\s+1/);
        expect(sessions()[path]).toBeUndefined();
        expect(imported()).toEqual([]);
      });

      (process.platform === "linux" ? it : it.skip)(`keeps OS-limited partial writes out of outgoing pages (remote-http: ${remote})`, () => {
        scanner("clean");
        if (remote) writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { gbrain: { type: "http", url: "http://fixture.invalid/mcp" } } }));
        const created = source("ordinary conversation ".repeat(300));
        const path = remote ? attributed(created) : created;
        env.LIMIT_STAGE_WRITES = "1";
        const result = run(["--scan-secrets"]);
        expect(result.stderr).toContain("EFBIG");
        expect(result.stdout).toMatch(/failed:\s+1/);
        expect(imported()).toEqual([]);
        expect(sessions()[path]).toBeUndefined();
        expect(readdirSync(join(home, "tmp"))).toEqual([]);
        expect(readdirSync(env.GSTACK_HOME).filter((p) => p.startsWith(".brain-ingest-write-"))).toEqual([]);
        const outgoing = join(env.GSTACK_HOME, "transcripts");
        if (existsSync(outgoing)) expect(readdirSync(outgoing, { recursive: true }).filter((p) => String(p).endsWith(".md"))).toEqual([]);
        delete env.LIMIT_STAGE_WRITES;
        expect(run(["--scan-secrets"]).status).toBe(0);
        expect(sessions()[path]).toBeDefined();
      });
    }

    it("checks the hash on requested incremental scans even when mtime is unchanged", () => {
      scanner("clean");
      const path = source();
      const time = new Date(Math.floor(Date.now() / 1000) * 1000);
      utimesSync(path, time, time);
      expect(run(["--scan-secrets"]).status).toBe(0);
      writeFileSync(path, readFileSync(path, "utf8") + appendRecord());
      utimesSync(path, time, time);
      expect(run(["--scan-secrets"]).status).toBe(0);
      expect(imported()[0].body).toContain("late ordinary update");
      expect(readFileSync(join(home, "imports"), "utf8").trim().split("\n")).toHaveLength(2);
    });

    // A1 changes the old no-scan contract on purpose: without --scan-secrets
    // the stamp used to describe the file as it was AFTER the import (its
    // newer self), so the appended record was never imported.
    it("does not stamp an append during an unscanned import, and the next run imports it (A1)", () => {
      const path = source();
      env.APPEND_DURING_IMPORT = path;
      env.APPEND_RECORD = appendRecord();
      expect(run().status).toBe(0);
      expect(sessions()[path]).toBeUndefined();
      delete env.APPEND_DURING_IMPORT;
      expect(run().status).toBe(0);
      expect(imported()[0].body).toContain("late ordinary update");
      expect(sessions()[path]).toMatchObject({ sha256: createHash("sha256").update(readFileSync(path)).digest("hex") });
    });
  });

  it("imports clean pages once in one batch and deduplicates the next run", () => {
    scanner("clean");
    const paths = [source(), source("another ordinary conversation")];
    const r = run(["--scan-secrets"]);
    expect(r.status).toBe(0);
    expect(imported()).toHaveLength(2);
    expect(Object.keys(sessions()).sort()).toEqual(paths.sort());
    expect(run(["--scan-secrets"]).stdout).toMatch(/skipped \(dedup\):\s+2/);
    expect(readFileSync(join(home, "imports"), "utf8").trim().split("\n")).toHaveLength(1);
    const scans = readFileSync(join(home, "scans"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(scans).toHaveLength(2);
    expect(scans.map((s) => s.body).sort()).toEqual(imported().map((p) => p.body).sort());
    for (const scan of scans) {
      expect(scan.dirMode).toBe(0o700);
      expect(scan.reportMode).toBe(0o600);
      expect(scan.inputMode).toBe(0o600);
      expect(existsSync(scan.report)).toBe(false);
      expect(existsSync(scan.input)).toBe(false);
    }
  });

  it("blocks a secret visible only after JSON decoding without recording it", () => {
    scanner("clean");
    const path = source('UNSAFE="synthetic"');
    expect(readFileSync(path, "utf8")).not.toContain('UNSAFE="synthetic"');
    const r = run(["--scan-secrets"]);
    expect(r.stdout).toMatch(/skipped \(secret-scan\):\s+1/);
    expect(imported()).toEqual([]);
    expect(sessions()[path]).toBeUndefined();
  });

  for (const mode of ["missing", "error", "malformed", "empty", "null", "invalid-finding", "overflow", "missing-report"]) {
    it(`refuses ${mode} scans and retries after repair`, () => {
      if (mode !== "missing") scanner(mode);
      const path = source();
      const r = run(["--scan-secrets"]);
      expect(r.stderr).toMatch(/secret-scan (missing|error)/);
      expect(imported()).toEqual([]);
      expect(sessions()[path]).toBeUndefined();
      expect(readdirSync(join(home, "tmp"))).toEqual([]);
      scanner("clean");
      expect(run(["--scan-secrets"]).status).toBe(0);
      expect(imported()).toHaveLength(1);
      expect(sessions()[path]).toBeDefined();
    });
  }

  describe("a session whose folder Git does not answer for waits for the next run", () => {
    const REMOTE = "https://example.com/acme/widget.git";
    let asked: string;
    let preload: string;

    /** A Git that runs `$HOME/git-hangs` while it exists, with the real limits recorded and cut to half a second. */
    beforeEach(() => {
      asked = join(home, "git-limits");
      preload = join(home, "git-limit.cjs");
      writeFileSync(join(bin, "git"), `#!/bin/sh\n[ -e "$HOME/git-hangs" ] && . "$HOME/git-hangs"\nexec "${Bun.which("git")}" "$@"\n`, { mode: 0o700 });
      writeFileSync(preload, `
const cp = require('child_process');
const actual = cp.spawnSync;
cp.spawnSync = function(file, args, options) {
  if (file !== 'git' || !args.includes('get-url')) return actual(file, args, options);
  require('fs').appendFileSync(${JSON.stringify(asked)}, options.timeout + '\\n');
  return actual(file, args, { ...options, timeout: require('fs').existsSync(${JSON.stringify(join(home, "git-hangs"))}) ? 500 : options.timeout });
};
require('module').syncBuiltinESMExports();
`);
    });

    const hang = (on: boolean, how = "exec sleep 20"): void => on ? writeFileSync(join(home, "git-hangs"), how) : rmSync(join(home, "git-hangs"));

    /** A session started in its own repository, `name`. */
    function sessionIn(name: string): string {
      const repo = join(home, name);
      for (const args of [["init", "-q", repo], ["-C", repo, "remote", "add", "origin", REMOTE]]) {
        expect(spawnSync("git", args, { env: { ...env, PATH: process.env.PATH! }, cwd: home, timeout: 30000 }).status).toBe(0);
      }
      const path = source();
      writeFileSync(path, readFileSync(path, "utf8").replace(JSON.stringify(home), JSON.stringify(repo)));
      return path;
    }

    it("is not filed under no repository, and goes to its own once Git answers", () => {
      const paths = [sessionIn("one"), sessionIn("two")];
      hang(true);
      const slow = run([], 30000, preload);
      expect(slow.status, slow.stderr).toBe(0);
      expect(slow.stderr).toContain("left 2 transcript(s) for the next run: Git did not answer for ");
      expect(imported()).toEqual([]);
      expect(sessions()).toEqual({});
      expect(readFileSync(asked, "utf8")).toBe("30000\n5000\n");
      const probe = run(["--probe"], 30000, preload);
      expect(probe.stdout).toMatch(/New \(never ingested\):\s+0/);
      expect(probe.stderr).toContain("left 2 transcript(s) for the next run");

      hang(false);
      expect(run([], 30000, preload).status).toBe(0);
      expect(imported().map((f) => f.path.split("/").slice(0, 3).join("/"))).toEqual(["transcripts/codex/acme-widget", "transcripts/codex/acme-widget"]);
      for (const path of paths) expect(sessions()[path]).toMatchObject({ source_id: expect.stringMatching(/^gstack-transcripts-widget-/) });
    });

    it.each([["hangs", "exec sleep 20"], ["is killed", "kill -KILL $$"]])("does not get past its repository's deny when Git %s", (_, how) => {
      const path = sessionIn("one");
      const denied = spawnSync("bash", [join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy"), "set", REMOTE, "deny"], { env: { ...env, PATH: process.env.PATH! }, encoding: "utf8", timeout: 30000 });
      expect(denied.status, denied.stderr).toBe(0);
      hang(true, how);
      expect(run([], 30000, preload).stderr).toContain("left 1 transcript(s) for the next run");
      expect(imported()).toEqual([]);
      hang(false);
      expect(run([], 30000, preload).stdout).toMatch(/skipped \(policy deny\):\s+1/);
      expect(imported()).toEqual([]);
      expect(sessions()[path]).toBeUndefined();
    });

    it("keeps an interrupted import's saved page until Git answers, then records it", () => {
      scanner("clean");
      const path = source();
      const dir = interruptedStage();
      rmSync(join(home, "imported.json"));
      hang(true);
      expect(run(["--scan-secrets"], 30000, preload).status).toBe(0);
      expect(imported()).toEqual([]);
      expect(existsSync(dir)).toBe(true);
      hang(false);
      expect(run(["--scan-secrets"], 30000, preload).status).toBe(0);
      expect(imported()).toHaveLength(1);
      expect(sessions()[path]).toBeDefined();
      expect(existsSync(dir)).toBe(false);
    });
  });

  it("enforces the production 60-second detect contract with a short real timeout and retries after repair", async () => {
    scanner("timeout");
    const path = source();
    const original = readFileSync(path);
    const preload = join(home, "scanner-timeout.cjs");
    const observed = join(home, "scanner-timeout.jsonl");
    writeFileSync(preload, String.raw`
const cp = require('child_process');
const { appendFileSync, realpathSync } = require('fs');
const { sep } = require('path');
const actual = cp.execFileSync;
const ownedHome = realpathSync(${JSON.stringify(home)});
const ownedTmp = realpathSync(${JSON.stringify(join(home, "tmp"))}) + sep;
const ownedScanner = realpathSync(${JSON.stringify(join(bin, "gitleaks"))});
cp.execFileSync = function(file, args, options) {
  if (file !== 'gitleaks' || args?.[0] !== 'detect') return actual(file, args, options);
  if (!ownedScanner.startsWith(ownedHome + sep)
    || realpathSync(Bun.which(file, { PATH: options.env.PATH })) !== ownedScanner
    || realpathSync(options.env.HOME) !== ownedHome
    || args.length !== 10 || args[1] !== '--no-git' || args[2] !== '--source'
    || args[4] !== '--report-format' || args[5] !== 'json' || args[6] !== '--report-path'
    || args[8] !== '--exit-code' || args[9] !== '0'
    || !realpathSync(args[3]).startsWith(ownedTmp) || !realpathSync(args[7]).startsWith(ownedTmp)
    || options.stdio !== 'ignore' || options.timeout !== 60000 || options.killSignal !== 'SIGKILL') {
    throw Error('Unexpected scanner or production detect contract');
  }
  appendFileSync(${JSON.stringify(observed)}, JSON.stringify({ phase: 'invoke', timeout: options.timeout,
    effectiveTimeout: 500, killSignal: options.killSignal }) + '\n');
  try { return actual(file, args, { ...options, timeout: 500 }); }
  catch (error) {
    appendFileSync(${JSON.stringify(observed)}, JSON.stringify({ phase: 'error', code: error.code,
      signal: error.signal, status: error.status, pid: error.pid }) + '\n');
    throw error;
  }
};
require('module').syncBuiltinESMExports();
`);
    const passthrough = spawnSync(process.execPath, ["--preload", preload, "-e", String.raw`
const { execFileSync } = require('child_process');
process.stdout.write(execFileSync('gitleaks', ['version'], { timeout: 60000, killSignal: 'SIGKILL' }));
process.stdout.write(execFileSync(process.execPath, ['-e', 'process.stdout.write("passthrough")'], { timeout: 60000, killSignal: 'SIGKILL' }));
`], { env, cwd: home, encoding: "utf8", timeout: 30000 });
    expect(passthrough.error).toBeUndefined();
    expect(passthrough.status, passthrough.stderr).toBe(0);
    expect(passthrough.stdout).toBe("8.30.1\npassthrough");
    expect(existsSync(observed)).toBe(false);
    const r = run(["--scan-secrets"], undefined, preload);
    const pid = Number(readFileSync(join(home, "scanner.pid"), "utf8"));
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
    expect(readFileSync(observed, "utf8").trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      { phase: "invoke", timeout: 60000, effectiveTimeout: 500, killSignal: "SIGKILL" },
      { phase: "error", code: "ETIMEDOUT", signal: "SIGKILL", status: null, pid },
    ]);
    const reapedBy = performance.now() + 500;
    let reaped = false;
    while (performance.now() < reapedBy) {
      try { process.kill(pid, 0); }
      catch (error) {
        expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
        reaped = true;
        break;
      }
      await Bun.sleep(10);
    }
    expect(reaped).toBe(true);
    expect(existsSync(join(home, "scanner-late"))).toBe(false);
    expect(r.stderr).toContain("secret-scan error");
    expect(imported()).toEqual([]);
    expect(sessions()[path]).toBeUndefined();
    expect(readFileSync(path)).toEqual(original);
    expect(readdirSync(join(home, "tmp"))).toEqual([]);
    scanner("clean");
    expect(run(["--scan-secrets"]).status).toBe(0);
    expect(imported()).toHaveLength(1);
    expect(sessions()[path]).toBeDefined();
    expect(readdirSync(join(home, "tmp"))).toEqual([]);
    expect(existsSync(join(home, "scanner-late"))).toBe(false);
  });

  it("does not stamp or import pages that could not pass the requested scan", () => {
    scanner("error");
    const path = source();
    run(["--scan-secrets"]);
    expect(sessions()[path]).toBeUndefined();
    expect(imported()).toEqual([]);
    scanner("clean");
    expect(run(["--scan-secrets"]).status).toBe(0);
    expect(sessions()[path]).toBeDefined();
    expect(imported()).toHaveLength(1);
  });

  it("accepts a complete clean report exactly at the 16 MiB ceiling", () => {
    scanner("ceiling");
    const path = source();
    expect(run(["--scan-secrets"]).status).toBe(0);
    expect(imported()).toHaveLength(1);
    expect(sessions()[path]).toBeDefined();
  });

  it("never stages unattributed transcripts for a remote-http brain (A4)", () => {
    scanner("clean");
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { gbrain: { type: "http", url: "http://fixture.invalid/mcp" } } }));
    const local = source("unattributed ordinary text");
    const shared = attributed(source("attributed ordinary text"));
    const result = run([]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("kept 1 unattributed transcript(s) on this machine: your agent uses a brain on another machine");
    expect(sessions()[local]).toBeUndefined();
    expect(sessions()[shared]).toMatchObject({ status: "staged" });
    const outgoing = join(env.GSTACK_HOME, "transcripts");
    const staged = readdirSync(outgoing, { recursive: true }).map(String).filter((f) => f.endsWith(".md"));
    expect(staged).toHaveLength(1);
    expect(staged[0]).not.toContain("_unattributed");
  });

  describe("a session with no repository goes only to a brain marked personal", () => {
    const PRIVATE = "invented private note";
    const URL_HTTP = "https://brain.example.invalid/mcp";
    const URL_PG = ["postgresql://owner", "first-pass@db.example.invalid:6543/brain?sslmode=require"].join(":");
    const setConfig = (value: Record<string, unknown> | string): void => {
      mkdirSync(join(home, ".gbrain"), { recursive: true });
      writeFileSync(join(home, ".gbrain", "config.json"), typeof value === "string" ? value : JSON.stringify(value));
    };
    const setMcp = (url: string): void => writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { gbrain: { type: "http", url } } }));
    const config = (...args: string[]): string => {
      const r = spawnSync("bash", [join(import.meta.dir, "..", "bin", "gstack-config"), ...args], { env: { ...env, PATH: process.env.PATH! }, cwd: home, encoding: "utf8", timeout: 30000 });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    const offeredKey = (stderr: string): string => {
      const m = stderr.match(/gstack-config set (brain_trust_policy@[0-9a-f]+) personal/);
      expect(m, stderr).not.toBeNull();
      return m![1];
    };
    const staged = (): string[] => {
      const root = join(env.GSTACK_HOME, "transcripts");
      return existsSync(root) ? readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith(".md")).map((f) => readFileSync(join(root, f), "utf8")) : [];
    };
    const sent = (): string => [...imported().map((f) => f.body), ...staged()].join("\n");

    it("a remote Postgres brain: kept local until marked, sent once marked personal, kept again once marked shared", () => {
      scanner("clean");
      setConfig({ engine: "postgres", database_url: URL_PG });
      const path = source(PRIVATE);
      const first = run([]);
      expect(first.status, first.stderr).toBe(0);
      expect(sent()).not.toContain(PRIVATE);
      expect(sessions()[path]).toBeUndefined();
      expect(first.stderr).not.toContain("first-pass");
      const key = offeredKey(first.stderr);

      config("set", key, "shared");
      const shared = run([]);
      expect(shared.stderr).toContain("the brain is remote and marked shared.");
      expect(offeredKey(shared.stderr)).toBe(key);
      expect(sent()).not.toContain(PRIVATE);

      config("set", key, "personal");
      const personal = run([]);
      expect(personal.status, personal.stderr).toBe(0);
      expect(personal.stderr).not.toContain("unattributed transcript(s) on this machine");
      expect(sent()).toContain(PRIVATE);
      expect(sessions()[path]).toBeDefined();
    });

    it("a brain reached over HTTP never gets them, even marked personal, because they would go through the artifacts repository", () => {
      setMcp(URL_HTTP);
      config("set", `brain_trust_policy@${config("endpoint-hash")}`, "personal");
      const path = source(PRIVATE);
      expect(run([]).stderr).toContain("gets pages through your artifacts repository");
      expect(sent()).not.toContain(PRIVATE);
      expect(sessions()[path]).toBeUndefined();
    });

    it("the mark setup gives every local engine does not mark a Postgres brain", () => {
      setConfig({ engine: "postgres", database_url: URL_PG });
      config("set", "brain_trust_policy@local", "personal");
      config("set", "brain_trust_policy", "personal");
      source(PRIVATE);
      expect(run([]).stderr).toContain("not marked personal or shared");
      expect(sent()).not.toContain(PRIVATE);
    });

    it("one brain's mark covers no other user, host, database or project, and survives a password change", () => {
      setConfig({ engine: "postgres", database_url: URL_PG });
      source(PRIVATE);
      const key = offeredKey(run([]).stderr);
      config("set", key, "personal");
      for (const other of [
        URL_PG.replace("owner:", "teammate:"), URL_PG.replace("db.example", "team.example"),
        URL_PG.replace("/brain", "/team"), `${URL_PG}&options=project%3Dteam`, `${URL_PG}&host=team.example.invalid`,
      ]) {
        setConfig({ engine: "postgres", database_url: other });
        expect(offeredKey(run([]).stderr)).not.toBe(key);
      }
      expect(sent()).not.toContain(PRIVATE);
      setConfig({ engine: "postgres", database_url: URL_PG.replace("first-pass", "second-pass") });
      expect(run([]).status).toBe(0);
      expect(sent()).toContain(PRIVATE);
    });

    it("the brain gbrain would really write to is the one judged", () => {
      setConfig({ engine: "postgres", database_url: URL_PG });
      source(PRIVATE);
      config("set", offeredKey(run([]).stderr), "personal");
      env.GBRAIN_DATABASE_URL = "postgresql://team@team.example.invalid/brain";
      expect(run([]).stderr).toContain("not marked personal or shared");
      expect(sent()).not.toContain(PRIVATE);
    });

    for (const [label, value] of [
      ["a config that does not parse", "{"],
      ["an address that does not parse", { engine: "postgres", database_url: "postgresql://a,b:x/brain" }],
      ["an address with no host", { engine: "postgres", database_url: "postgresql:///brain" }],
      ["a remote MCP with no address", { remote_mcp: { issuer_url: "https://x.invalid" } }],
    ] as const) {
      it(`${label} counts as shared`, () => {
        setConfig(value);
        source(PRIVATE);
        expect(run([]).stderr).toContain("its address could not be read, so it is treated as shared");
        expect(sent()).not.toContain(PRIVATE);
      });
    }

    it("a leftover Postgres address in a PGLite config is judged, because gbrain is given it", () => {
      setConfig({ engine: "pglite", database_url: URL_PG });
      source(PRIVATE);
      expect(run([]).stderr).toContain("not marked personal or shared");
      expect(sent()).not.toContain(PRIVATE);
    });

    it("a brain on this machine still gets them unmarked", () => {
      setConfig({ engine: "pglite", database_path: join(home, ".gbrain", "brain.pglite") });
      source(PRIVATE);
      expect(run([]).status).toBe(0);
      expect(sent()).toContain(PRIVATE);
    });

    it("pages staged for a personal brain are not resumed into a shared one", () => {
      scanner("clean");
      setConfig({ engine: "postgres", database_url: URL_PG });
      source(PRIVATE);
      const key = offeredKey(run([]).stderr);
      config("set", key, "personal");
      const dir = interruptedStage();
      rmSync(join(home, "imported.json"), { force: true });
      config("set", key, "shared");
      const r = run([]);
      expect(r.stderr).toContain("marked shared");
      expect(sent()).not.toContain(PRIVATE);
      expect(existsSync(dir)).toBe(false);
    });

    it("a session an older gstack put in gbrain's default source stays local, not sent there again", () => {
      setConfig({ engine: "pglite", database_path: join(home, ".gbrain", "brain.pglite") });
      const path = source("an ordinary note");
      expect(run([]).status).toBe(0);
      const file = join(env.GSTACK_HOME, ".transcript-ingest-state.json");
      const state = JSON.parse(readFileSync(file, "utf8"));
      state.sessions[path].source_id = "default";
      writeFileSync(file, JSON.stringify(state));
      rmSync(join(home, "imported.json"), { force: true });
      setConfig({ engine: "postgres", database_url: URL_PG });
      const other = JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: PRIVATE }] } });
      writeFileSync(path, `${readFileSync(path, "utf8").trimEnd()}\n${other}\n`);
      config("set", offeredKey(run([]).stderr), "personal");
      expect(run([]).stderr).toContain("an earlier version of each is in a gbrain source other people may search");
      expect(sent()).not.toContain(PRIVATE);
    });

    it("a page that kept a repository's path but has no repository is not resumed into a shared brain", () => {
      setConfig({ engine: "postgres", database_url: URL_PG });
      const dir = resume(`---\ntype: transcript\ngit_remote: _unattributed\n---\n\n${PRIVATE}\n`);
      mkdirSync(join(dir, "transcripts", "codex", "acme-app"), { recursive: true });
      renameSync(join(dir, "nested", "extra.md"), join(dir, "transcripts", "codex", "acme-app", "extra.md"));
      source("another conversation");
      run([]);
      expect(sent()).not.toContain(PRIVATE);
      expect(existsSync(dir)).toBe(false);
    });

    it("a session whose repository can't be told stays local while repository policies are set", () => {
      setConfig({ engine: "postgres", database_url: URL_PG });
      const path = source(PRIVATE);
      const gone = readFileSync(path, "utf8").replaceAll(JSON.stringify(home), JSON.stringify(join(home, "deleted-worktree")));
      writeFileSync(path, gone);
      config("set", offeredKey(run([]).stderr), "personal");
      const policy = join(env.GSTACK_HOME, "gbrain-repo-policy.json");
      const denied = spawnSync("bash", [join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy"), "set", "https://example.invalid/acme/widget.git", "deny"], { env: { ...env, PATH: process.env.PATH! }, encoding: "utf8", timeout: 30000 });
      expect(denied.status, denied.stderr).toBe(0);
      expect(run([]).stderr).toContain("so a repository policy you set could apply to them");
      expect(sent()).not.toContain(PRIVATE);
      expect(sessions()[path]).toBeUndefined();
      rmSync(policy);
      expect(run([]).status).toBe(0);
      expect(sent()).toContain(PRIVATE);
    });

    it("a repository whose name ends in .md still imports", () => {
      setConfig({ engine: "postgres", database_url: URL_PG });
      const work = join(home, "notes");
      mkdirSync(work);
      for (const args of [["init", "-q", work], ["-C", work, "remote", "add", "origin", "https://example.invalid/acme/notes.md.git"]]) expect(spawnSync("git", args, { env, timeout: 30000 }).status).toBe(0);
      const path = source("a page about notes");
      writeFileSync(path, readFileSync(path, "utf8").replaceAll(JSON.stringify(home), JSON.stringify(work)));
      const r = run([]);
      expect(r.status, r.stderr).toBe(0);
      expect(sent()).toContain("a page about notes");
    });

    it("a deny set while pages are scanned stops the import", () => {
      setConfig({ engine: "postgres", database_url: URL_PG });
      source(PRIVATE);
      config("set", offeredKey(run([]).stderr), "personal");
      const policy = join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy");
      writeFileSync(join(bin, "gitleaks"), `#!/bin/sh
[ "$1" = version ] && { echo 8.30.1; exit 0; }
PATH='${process.env.PATH}' bash '${policy}' set _unattributed deny >/dev/null
while [ $# -gt 0 ]; do [ "$1" = --report-path ] && printf '[]' > "$2"; shift; done
`, { mode: 0o700 });
      const r = run(["--scan-secrets"]);
      expect(r.stderr).toContain("nothing was sent: a repository policy changed during this run");
      expect(sent()).not.toContain(PRIVATE);
    });

    for (const [route, stops] of [["imported", "nothing was sent: a repository policy changed during this run"], ["staged for a brain over HTTP", "kept 1 transcript(s) on this machine: a repository policy changed"]] as const) {
      it(`a deny set on another origin URL while pages are scanned stops a page ${route}`, () => {
        if (route === "imported") setConfig({ engine: "postgres", database_url: URL_PG });
        else setMcp(URL_HTTP);
        const path = attributed(source(PRIVATE));
        expect(spawnSync("git", ["-C", join(home, "remote-repo"), "remote", "set-url", "--add", "origin", "https://example.com/second.git"], { env, timeout: 10000 }).status).toBe(0);
        const policy = join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy");
        const set = (url: string, tier: string) => `PATH='${process.env.PATH}' bash '${policy}' set https://example.com/${url}.git ${tier} >/dev/null`;
        expect(spawnSync("sh", ["-c", set("remote", "read-write")], { env, timeout: 30000 }).status).toBe(0);
        writeFileSync(join(bin, "gitleaks"), `#!/bin/sh
[ "$1" = version ] && { echo 8.30.1; exit 0; }
${set("second", "deny")}
while [ $# -gt 0 ]; do [ "$1" = --report-path ] && printf '[]' > "$2"; shift; done
`, { mode: 0o700 });
        expect(run(["--scan-secrets"]).stderr).toContain(stops);
        expect(sent()).not.toContain(PRIVATE);
        expect(sessions()[path]).toBeUndefined();
      });
    }

    it("a saved page whose session is gone is neither sent nor lost when a first policy appears before the import", () => {
      setConfig({ engine: "pglite", database_path: join(home, "brain") });
      const stage = resume("---\ntype: transcript\ngit_remote: _unattributed\n---\n\nanother conversation\n", source("another conversation"));
      writeFileSync(join(stage, "nested", "extra.md"), `---\ntype: transcript\ngit_remote: example.com/remote\n---\n\n${PRIVATE}\n`);
      const named = stage.replace(/-src-default$/, "-src-gstack-transcripts-fixture");
      renameSync(stage, named);
      env.GSTACK_INGEST_RESUME_DIR = named;
      const policy = join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy");
      renameSync(join(bin, "gbrain"), join(bin, "gbrain-real"));
      writeFileSync(join(bin, "gbrain"), `#!/bin/sh
[ "$1" = sources ] && PATH='${process.env.PATH}' bash '${policy}' set https://example.com/second.git deny >/dev/null
exec "$(dirname "$0")/gbrain-real" "$@"
`, { mode: 0o700 });
      expect(run([]).stderr).toContain("nothing was sent: a repository policy changed during this run, or can't be read");
      expect(sent()).not.toContain(PRIVATE);
      expect(readFileSync(join(named, "nested", "extra.md"), "utf8")).toContain(PRIVATE);
    });

    it("saved pages are set aside, not deleted, when the brain is a shared one now, even while a session file is there", () => {
      setConfig({ engine: "postgres", database_url: URL_PG });
      const emptied = source(PRIVATE);
      writeFileSync(emptied, "");
      const stage = resume(`---\ntype: transcript\ngit_remote: _unattributed\nsource_path: ${JSON.stringify(emptied)}\n---\n\n${PRIVATE}\n`);
      const r = run([]);
      expect(sent()).not.toContain(PRIVATE);
      expect(existsSync(stage)).toBe(false);
      const kept = r.stderr.match(/interrupted import in (\S+);/)![1]!;
      expect(readFileSync(join(kept, "nested", "extra.md"), "utf8")).toContain(PRIVATE);
    });

    it("a saved page whose session is gone is not sent when a first policy appears while pages are scanned", () => {
      setConfig({ engine: "pglite", database_path: join(home, "brain") });
      const stage = resume(`---\ntype: transcript\ngit_remote: example.com/remote\n---\n\n${PRIVATE}\n`);
      attributed(source("another conversation in a clone with one origin URL"));
      const policy = join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy");
      writeFileSync(join(bin, "gitleaks"), `#!/bin/sh
[ "$1" = version ] && { echo 8.30.1; exit 0; }
PATH='${process.env.PATH}' bash '${policy}' set https://example.com/second.git deny >/dev/null
while [ $# -gt 0 ]; do [ "$1" = --report-path ] && printf '[]' > "$2"; shift; done
`, { mode: 0o700 });
      expect(run(["--scan-secrets"]).stderr).toContain("nothing was sent: a repository policy changed during this run, or can't be read");
      expect(sent()).not.toContain(PRIVATE);
      expect(existsSync(join(stage, "nested", "extra.md"))).toBe(true);
    });

    it("a brain over HTTP whose registration goes away while the run starts gets nothing", () => {
      const claude = join(home, ".claude.json");
      setMcp(URL_HTTP);
      renameSync(claude, join(home, "first.json"));
      expect(spawnSync("mkfifo", [claude], { env: { PATH: process.env.PATH! }, timeout: 10000 }).status).toBe(0);
      const answers = Bun.spawn(["sh", "-c", `cat "$0" > "$1"; sleep 0.5; while :; do printf '{}' > "$1"; sleep 0.1; done`, join(home, "first.json"), claude], { env: { PATH: process.env.PATH! } });
      try {
        const path = source(PRIVATE);
        expect(run([]).stderr).toContain("gets pages through your artifacts repository");
        expect(sent()).not.toContain(PRIVATE);
        expect(sessions()[path]).toBeUndefined();
      } finally {
        answers.kill();
      }
    });

    it("a first policy set just before the import stops a page whose repository is not known", () => {
      setConfig({ engine: "postgres", database_url: URL_PG });
      const path = source(PRIVATE);
      config("set", offeredKey(run([]).stderr), "personal");
      writeFileSync(path, readFileSync(path, "utf8").replaceAll(JSON.stringify(home), JSON.stringify(join(home, "gone"))));
      const policy = join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy");
      renameSync(join(bin, "gbrain"), join(bin, "gbrain-real"));
      writeFileSync(join(bin, "gbrain"), `#!/bin/sh
[ "$1" = sources ] && PATH='${process.env.PATH}' bash '${policy}' set https://example.invalid/acme/widget.git deny >/dev/null
exec "$(dirname "$0")/gbrain-real" "$@"
`, { mode: 0o700 });
      const r = run([]);
      expect(r.stderr).toContain("nothing was sent: a repository policy changed during this run");
      expect(sent()).not.toContain(PRIVATE);
    });

    it("a brain switched from Postgres to HTTP while pages are scanned gets nothing", () => {
      setConfig({ engine: "postgres", database_url: URL_PG });
      source(PRIVATE);
      config("set", offeredKey(run([]).stderr), "personal");
      setMcp(URL_HTTP);
      const claude = join(home, ".claude.json");
      renameSync(claude, join(home, "later.json"));
      writeFileSync(join(bin, "gitleaks"), `#!/bin/sh
[ "$1" = version ] && { echo 8.30.1; exit 0; }
cp "$HOME/later.json" "$HOME/.claude.json"
while [ $# -gt 0 ]; do [ "$1" = --report-path ] && printf '[]' > "$2"; shift; done
`, { mode: 0o700 });
      const r = run(["--scan-secrets"]);
      expect(r.stderr).toContain("nothing was sent: the brain changed during this run");
      expect(sent()).not.toContain(PRIVATE);
    });

    it("a brain switched from this machine to a shared one during the last policy check gets nothing", () => {
      setConfig({ engine: "pglite", database_path: join(home, "brain") });
      source(PRIVATE);
      expect(spawnSync("bash", [join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy"), "set", "https://example.invalid/acme/widget.git", "deny"], { env: { ...env, PATH: process.env.PATH! }, timeout: 30000 }).status).toBe(0);
      const shared = JSON.stringify({ engine: "postgres", database_url: "postgresql://team@team.example.invalid/brain" });
      writeFileSync(join(bin, "jq"), `#!/bin/sh
ls "$GSTACK_HOME"/.staging-ingest-* >/dev/null 2>&1 && printf '%s' '${shared}' > "$HOME/.gbrain/config.json"
exec '${Bun.which("jq")}' "$@"
`, { mode: 0o700 });
      const r = run([]);
      expect(r.stderr).toContain("nothing was sent: the brain changed during this run");
      expect(sent()).not.toContain(PRIVATE);
    });

    it("a brain switched to a shared one while pages are scanned gets nothing", () => {
      setConfig({ engine: "postgres", database_url: URL_PG });
      const path = source(PRIVATE);
      config("set", offeredKey(run([]).stderr), "personal");
      const shared = JSON.stringify({ engine: "postgres", database_url: "postgresql://team@team.example.invalid/brain" });
      writeFileSync(join(bin, "gitleaks"), `#!/bin/sh
[ "$1" = version ] && { echo 8.30.1; exit 0; }
printf '%s' '${shared}' > "$HOME/.gbrain/config.json"
while [ $# -gt 0 ]; do [ "$1" = --report-path ] && printf '[]' > "$2"; shift; done
`, { mode: 0o700 });
      const r = run(["--scan-secrets"]);
      expect(r.status, r.stderr).not.toBe(0);
      expect(r.stderr).toContain("nothing was sent: the brain changed during this run");
      expect(sent()).not.toContain(PRIVATE);
      expect(sessions()[path]).toBeUndefined();
    });
  });

  describe("a loopback gbrain serve --http over the local engine is a local brain (#3539)", () => {
    const PG = { engine: "postgres", database_url: "postgresql://u@localhost:5432/brain" };
    const loopback = { mcpServers: { gbrain: { type: "http", url: "http://127.0.0.1:3131/mcp", headers: { Authorization: "Bearer x" } } } };
    const remote = { mcpServers: { gbrain: { type: "http", url: "http://fixture.invalid/mcp" } } };
    function gbrainConfig(cfg: Record<string, unknown>): void {
      mkdirSync(join(home, ".gbrain"), { recursive: true });
      writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify(cfg));
    }
    function claudeJson(cfg: unknown): void {
      writeFileSync(join(home, ".claude.json"), JSON.stringify(cfg));
    }
    function outgoing(): string[] {
      const root = join(env.GSTACK_HOME, "transcripts");
      return existsSync(root) ? readdirSync(root, { recursive: true }).map(String).filter((f: string) => f.endsWith(".md")) : [];
    }
    // The fixture gbrain answers `import` but not the landing lookup, so an
    // imported page stops at imported_unverified; either way it went through
    // `gbrain import` into a per-repository transcript source, not the
    // remote-http staging.
    const importedEntry = {
      status: expect.stringMatching(/^(ingested|imported_unverified)$/),
      source_id: expect.stringMatching(/^gstack-transcripts-/),
    };

    it("imports through gbrain instead of staging for a brain admin", () => {
      scanner("clean");
      gbrainConfig(PG);
      claudeJson(loopback);
      const path = attributed(source());
      const r = run([]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).not.toContain("remote-http mode");
      expect(imported()).toHaveLength(1);
      expect(outgoing()).toEqual([]);
      expect(sessions()[path]).toMatchObject(importedEntry);
    });

    it("keeps staging for a non-loopback URL even with a local engine", () => {
      scanner("clean");
      gbrainConfig(PG);
      claudeJson(remote);
      const path = attributed(source());
      expect(run([]).status).toBe(0);
      expect(imported()).toEqual([]);
      expect(outgoing()).toHaveLength(1);
      expect(sessions()[path]).toMatchObject({ status: "staged", source_id: "remote-http" });
    });

    it("keeps staging for a loopback URL over a local PGLite (Path 4 split-engine through a tunnel)", () => {
      scanner("clean");
      gbrainConfig({ engine: "pglite", database_path: join(home, ".gbrain", "brain.pglite") });
      claudeJson(loopback);
      const path = attributed(source());
      expect(run([]).status).toBe(0);
      expect(imported()).toEqual([]);
      expect(outgoing()).toHaveLength(1);
      expect(sessions()[path]).toMatchObject({ status: "staged", source_id: "remote-http" });
    });

    it("keeps staging for a loopback URL when gbrain's config carries remote_mcp", () => {
      scanner("clean");
      gbrainConfig({ ...PG, remote_mcp: { mcp_url: "http://127.0.0.1:3131/mcp" } });
      claudeJson(loopback);
      const path = attributed(source());
      expect(run([]).status).toBe(0);
      expect(imported()).toEqual([]);
      expect(outgoing()).toHaveLength(1);
      expect(sessions()[path]).toMatchObject({ status: "staged", source_id: "remote-http" });
    });

    const stdio = { mcpServers: { gbrain: { type: "stdio", command: "gbrain", args: ["serve"] } } };
    for (const [label, local] of [["loopback http", loopback], ["stdio", stdio]] as const) {
      it(`re-imports pages left staged by an earlier remote-http run once the brain is local (${label})`, () => {
        scanner("clean");
        claudeJson(remote);
        const path = attributed(source());
        expect(run([]).status).toBe(0);
        expect(sessions()[path]).toMatchObject({ status: "staged", source_id: "remote-http" });
        // Still remote: the staged page counts as unchanged, as before.
        expect(run(["--probe"]).stdout).toMatch(/Unchanged:\s+1/);

        gbrainConfig(PG);
        claudeJson(local);
        const probe = run(["--probe"]);
        expect(probe.stdout).toMatch(/New \(never ingested\):\s+1/);
        expect(probe.stdout).toMatch(/Unchanged:\s+0/);
        const r = run(["--incremental"]);
        expect(r.status, r.stderr).toBe(0);
        expect(imported()).toHaveLength(1);
        expect(sessions()[path]).toMatchObject(importedEntry);
        expect(run(["--probe"]).stdout).toMatch(/Unchanged:\s+1/);
      });
    }
  });

  it("scans remote-http pages before persistent staging", () => {
    scanner("clean");
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { gbrain: { type: "http", url: "http://fixture.invalid/mcp" } } }));
    const bad = attributed(source('UNSAFE="synthetic"'));
    const clean = attributed(source());
    expect(run(["--scan-secrets"]).status).toBe(0);
    expect(imported()).toEqual([]);
    expect(sessions()[bad]).toBeUndefined();
    expect(sessions()[clean]).toBeDefined();
    const root = join(env.GSTACK_HOME, "transcripts");
    const pages = readdirSync(root, { recursive: true }).filter((path) => String(path).endsWith(".md"));
    expect(pages).toHaveLength(1);
    expect(readFileSync(join(root, String(pages[0])), "utf8")).toContain("ordinary conversation");
  });

  it("leaves scanning opt-in", () => {
    const path = source('UNSAFE="synthetic"');
    expect(run().status).toBe(0);
    expect(imported()).toHaveLength(1);
    expect(sessions()[path]).toBeDefined();
    expect(existsSync(join(home, "scans"))).toBe(false);
  });

  it("refuses unsafe extra resumed bytes and preserves the stage without success state", () => {
    scanner("clean");
    const path = source();
    const dir = resume('UNSAFE="synthetic"');
    expect(run(["--scan-secrets"]).status).toBe(1);
    expect(imported()).toEqual([]);
    expect(sessions()[path]).toBeUndefined();
    expect(existsSync(dir)).toBe(true);
  });

  it("rescans clean resumed bytes and retries a failed scanner without restaging", () => {
    const path = source();
    env.REJECT_IMPORT = "1";
    expect(run().status).toBe(1);
    const stagedBody = imported()[0].body;
    rmSync(join(home, "imported.json"));
    delete env.REJECT_IMPORT;
    const dir = resume(stagedBody, path);
    scanner("error");
    expect(run(["--scan-secrets"]).status).toBe(1);
    expect(imported()).toEqual([]);
    expect(sessions()[path]).toBeUndefined();
    expect(existsSync(dir)).toBe(true);
    scanner("clean");
    expect(run(["--scan-secrets"]).status).toBe(0);
    expect(imported().map((p) => p.body)).toEqual([stagedBody]);
    expect(sessions()[path]).toBeDefined();
  });

  it("does not stamp changed source bytes that were not scanned or imported on resume", () => {
    scanner("clean");
    const path = source();
    env.REJECT_IMPORT = "1";
    expect(run().status).toBe(1);
    const stagedBody = imported()[0].body;
    delete env.REJECT_IMPORT;
    resume(stagedBody, path);
    const records = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    records[1].payload.content[0].text = 'UNSAFE="synthetic"';
    writeFileSync(path, records.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    expect(run(["--scan-secrets"]).status).toBe(0);
    expect(imported().map((p) => p.body)).toEqual([stagedBody]);
    expect(sessions()[path]).toBeUndefined();
    expect(existsSync(env.GSTACK_INGEST_RESUME_DIR)).toBe(true);
    delete env.GSTACK_INGEST_RESUME_DIR;
    rmSync(join(home, "imported.json"));
    expect(run(["--scan-secrets"]).stdout).toMatch(/skipped \(secret-scan\):\s+1/);
    expect(imported()).toEqual([]);
    expect(sessions()[path]).toBeUndefined();
  });

  it("refuses resumed symlinks rather than scanning outside owned staging", () => {
    scanner("clean");
    const path = source();
    const dir = resume("safe page", path);
    const target = join(home, "outside.md");
    writeFileSync(target, "outside content");
    symlinkSync(target, join(dir, "linked.md"));
    expect(run(["--scan-secrets"]).status).toBe(1);
    expect(imported()).toEqual([]);
    expect(sessions()[path]).toBeUndefined();
    expect(readFileSync(target, "utf8")).toBe("outside content");
    expect(existsSync(dir)).toBe(true);
  });

  it("retains the already-correct import exit-1 rejection and retry", () => {
    scanner("clean");
    const path = source();
    env.REJECT_IMPORT = "1";
    expect(run(["--scan-secrets"]).status).toBe(1);
    expect(sessions()[path]).toBeUndefined();
    delete env.REJECT_IMPORT;
    expect(run(["--scan-secrets"]).status).toBe(0);
    expect(sessions()[path]).toBeDefined();
  });

  (realScanner ? it : it.skip)("real gitleaks 8.30.1 imports clean pages and blocks recognized escaped secrets", () => {
    scanner("real");
    const version = spawnSync(realScanner!, ["version"], { env, timeout: 10000, encoding: "utf8" });
    expect(version.stdout.trim()).toBe("8.30.1");
    const clean = source();
    expect(run(["--scan-secrets"]).status).toBe(0);
    expect(imported()).toHaveLength(1);
    expect(sessions()[clean]).toBeDefined();
    rmSync(join(home, "imported.json"));
    const secret = `LINKEDIN_CLIENT_SECRET="${randomBytes(8).toString("hex")}"`;
    const path = source(secret);
    const report = join(home, "raw-report.json");
    const raw = spawnSync(realScanner!, ["detect", "--no-git", "--source", path, "--report-format", "json", "--report-path", report, "--exit-code", "0"], { env, cwd: home, timeout: 10000, encoding: "utf8" });
    expect(raw.status).toBe(0);
    expect(JSON.parse(readFileSync(report, "utf8"))).toEqual([]);
    const rendered = join(home, "rendered.md");
    writeFileSync(rendered, secret);
    const positive = spawnSync(realScanner!, ["detect", "--no-git", "--source", rendered, "--report-format", "json", "--report-path", report, "--exit-code", "0"], { env, cwd: home, timeout: 10000, encoding: "utf8" });
    expect(positive.status).toBe(0);
    expect(JSON.parse(readFileSync(report, "utf8")).some((finding: { RuleID: string }) => finding.RuleID === "linkedin-client-secret")).toBe(true);
    const r = run(["--scan-secrets"]);
    expect(r.stdout).toMatch(/skipped \(secret-scan\):\s+1/);
    expect(imported()).toEqual([]);
    expect(sessions()[path]).toBeUndefined();
    expect(r.stderr).not.toContain(secret);
  });

  (realScanner ? it : it.skip)("real scanner config errors remain retryable", () => {
    scanner("real");
    const path = source();
    const config = join(home, "broken.toml");
    writeFileSync(config, "[not-valid");
    env.GITLEAKS_CONFIG = config;
    expect(run(["--scan-secrets"]).stderr).toContain("secret-scan error");
    expect(imported()).toEqual([]);
    expect(sessions()[path]).toBeUndefined();
    delete env.GITLEAKS_CONFIG;
    expect(run(["--scan-secrets"]).status).toBe(0);
    expect(imported()).toHaveLength(1);
    expect(sessions()[path]).toBeDefined();
  });

  (realScanner ? it : it.skip)("real scanner checks unsafe resumed pages, including extra files", () => {
    scanner("real");
    const path = source();
    const secret = `LINKEDIN_CLIENT_SECRET="${randomBytes(8).toString("hex")}"`;
    const dir = resume(secret);
    expect(run(["--scan-secrets"]).status).toBe(1);
    expect(imported()).toEqual([]);
    expect(sessions()[path]).toBeUndefined();
    expect(existsSync(dir)).toBe(true);
    writeFileSync(join(dir, "nested", "extra.md"), "now clean");
    expect(run(["--scan-secrets"]).status).toBe(0);
    expect(imported().map((p) => p.body)).toEqual(["now clean"]);
  });
});

// ── Helpers ────────────────────────────────────────────────────────────────

function makeTestHome(): string {
  return mkdtempSync(join(tmpdir(), "gstack-memory-ingest-"));
}

function isolateGitRemote(repo: string, url: string): void {
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 10_000 });
    expect(result.status).toBe(0);
    return result.stdout.trim();
  };
  expect(git("config", "--get", "remote.origin.url")).toBe(url);
  git("config", "--local", `url.${url}.insteadOf`, url);
  expect(git("remote", "get-url", "origin")).toBe(url);
}

/**
 * These cases exercise transcript ingest after the user consented, so the
 * isolated state root gets `transcript_ingest_mode: recent` unless the case
 * set the key itself. The no-consent paths live in
 * gstack-gbrain-sync-transcript-mode.test.ts.
 */
function seedTranscriptConsent(gstackHome: string | undefined): void {
  if (!gstackHome) return;
  mkdirSync(gstackHome, { recursive: true });
  const config = join(gstackHome, "config.yaml");
  const current = existsSync(config) ? readFileSync(config, "utf-8") : "";
  if (!/^transcript_ingest_mode:/m.test(current)) writeFileSync(config, `${current}transcript_ingest_mode: recent\n`);
}

function runScript(args: string[], env: Record<string, string> = {}): { stdout: string; stderr: string; exitCode: number } {
  seedTranscriptConsent(env.GSTACK_HOME);
  const result = spawnSync("bun", [SCRIPT, ...args], {
    encoding: "utf-8",
    timeout: 30000,
    env: { ...process.env, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", GEMINI_CLI_HOME: "", GEMINI_CONFIG_DIR: "", ...env },
  });
  return {
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    exitCode: result.status ?? 1,
  };
}

function writeClaudeCodeSession(home: string, projectName: string, sessionId: string, content: string): string {
  const projectsDir = join(home, ".claude", "projects", projectName);
  mkdirSync(projectsDir, { recursive: true });
  const file = join(projectsDir, `${sessionId}.jsonl`);
  writeFileSync(file, content, "utf-8");
  return file;
}

function writeCodexSession(home: string, ymd: string, content: string): string {
  const [y, m, d] = ymd.split("-");
  const dir = join(home, ".codex", "sessions", y, m, d);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-${Date.now()}.jsonl`);
  writeFileSync(file, content, "utf-8");
  return file;
}

// ── --help and --probe ─────────────────────────────────────────────────────

describe("gstack-memory-ingest CLI", () => {
  it("prints usage on --help and exits 0", () => {
    const r = runScript(["--help"]);
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toContain("Usage: gstack-memory-ingest");
    expect(r.stderr).toContain("--probe");
    expect(r.stderr).toContain("--incremental");
    expect(r.stderr).toContain("--bulk");
  });

  it("rejects unknown arguments with exit 1", () => {
    const r = runScript(["--bogus-flag"]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("Unknown argument: --bogus-flag");
  });

  it("--probe on empty home reports 0 files", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const r = runScript(["--probe"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Total files in window: 0");
    rmSync(home, { recursive: true, force: true });
  });

  it("--probe finds Claude Code sessions", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const session = `{"type":"user","message":{"role":"user","content":"hello"},"timestamp":"${new Date().toISOString()}","cwd":"/tmp/x"}\n{"type":"assistant","message":{"role":"assistant","content":"hi"},"timestamp":"${new Date().toISOString()}"}\n`;
    writeClaudeCodeSession(home, "tmp-x", "abc123", session);

    const r = runScript(["--probe", "--include-unattributed"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Total files in window: 1");
    expect(r.stdout).toContain("transcript");
    rmSync(home, { recursive: true, force: true });
  });

  it("--probe finds Codex sessions", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const today = new Date();
    const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    const session = `{"type":"session_meta","payload":{"id":"sess-xyz","cwd":"/tmp/x","git":{"repository_url":"https://github.com/foo/bar"}},"timestamp":"${today.toISOString()}"}\n`;
    writeCodexSession(home, ymd, session);

    const r = runScript(["--probe", "--include-unattributed"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Total files in window: 1");
    rmSync(home, { recursive: true, force: true });
  });

  it("--probe finds gstack artifacts (learnings, eureka, ceo-plan)", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(join(gstackHome, "analytics"), { recursive: true });
    mkdirSync(join(gstackHome, "projects", "foo-bar", "ceo-plans"), { recursive: true });

    writeFileSync(join(gstackHome, "analytics", "eureka.jsonl"), '{"insight":"lake first"}\n');
    writeFileSync(join(gstackHome, "projects", "foo-bar", "learnings.jsonl"), '{"key":"a","insight":"b"}\n');
    writeFileSync(join(gstackHome, "projects", "foo-bar", "ceo-plans", "2026-05-01-test.md"), "# Plan\n");

    const r = runScript(["--probe"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Total files in window: 3");
    expect(r.stdout).toContain("eureka");
    expect(r.stdout).toContain("learning");
    expect(r.stdout).toContain("ceo-plan");
    rmSync(home, { recursive: true, force: true });
  });

  it("--sources filter limits the walk to specific types", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(join(gstackHome, "analytics"), { recursive: true });
    mkdirSync(join(gstackHome, "projects", "foo", "ceo-plans"), { recursive: true });

    writeFileSync(join(gstackHome, "analytics", "eureka.jsonl"), '{"insight":"x"}\n');
    writeFileSync(join(gstackHome, "projects", "foo", "learnings.jsonl"), '{"key":"a"}\n');

    const r = runScript(["--probe", "--sources", "eureka"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Total files in window: 1");
    expect(r.stdout).toContain("eureka");
    expect(r.stdout).not.toContain("learning ");
    rmSync(home, { recursive: true, force: true });
  });

  it("--sources rejects empty list with exit 1", () => {
    const r = runScript(["--probe", "--sources", "bogus"]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("--sources must include at least one of");
  });
});

// ── State file behavior ────────────────────────────────────────────────────

describe("gstack-memory-ingest state file", () => {
  it("--incremental on empty home creates state file with schema_version: 2", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const r = runScript(["--incremental", "--quiet"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    const statePath = join(gstackHome, ".transcript-ingest-state.json");
    expect(existsSync(statePath)).toBe(true);
    const state = JSON.parse(readFileSync(statePath, "utf-8"));
    expect(state.schema_version).toBe(2);
    expect(state.last_writer).toBe("gstack-memory-ingest");
    rmSync(home, { recursive: true, force: true });
  });

  it("backs up state file on schema_version mismatch", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const statePath = join(gstackHome, ".transcript-ingest-state.json");
    writeFileSync(statePath, JSON.stringify({ schema_version: 999, sessions: {} }), "utf-8");

    const r = runScript(["--incremental", "--quiet"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    expect(existsSync(statePath + ".bak")).toBe(true);

    const fresh = JSON.parse(readFileSync(statePath, "utf-8"));
    expect(fresh.schema_version).toBe(2);
    rmSync(home, { recursive: true, force: true });
  });

  it("backs up state file on JSON parse error", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const statePath = join(gstackHome, ".transcript-ingest-state.json");
    writeFileSync(statePath, "{ this is not valid json", "utf-8");

    const r = runScript(["--incremental", "--quiet"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    expect(existsSync(statePath + ".bak")).toBe(true);
    rmSync(home, { recursive: true, force: true });
  });
});

// ── Security: cwd in transcript JSONL must not reach a shell ─────────────

describe("gstack-memory-ingest security: untrusted cwd cannot trigger shell substitution", () => {
  it("does not invoke /bin/sh when a transcript record contains $() in cwd", () => {
    // Transcript JSONL is an untrusted surface — a record's `.cwd` value
    // can be set by anyone who can write to ~/.claude/projects (cross-machine
    // share, prompt-injection appending to the active session log, etc.).
    // resolveGitRemote() must use execFileSync, not execSync with template
    // interpolation, or `cwd="$(...)"` triggers command substitution under
    // /bin/sh -c on the next ingest run.
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    const markerDir = mkdtempSync(join(tmpdir(), "gstack-mi-cwd-marker-"));
    const marker = join(markerDir, "PWNED");
    // Plain $(...) — what an attacker would write into a transcript record.
    // execFileSync passes this verbatim to git as a -C argument; execSync
    // (the prior code path) wrapped it in a /bin/sh -c template that ran
    // the substitution.
    const malicious = "$(touch " + marker + ")";

    const record = JSON.stringify({
      type: "user",
      uuid: "11111111-1111-1111-1111-111111111111",
      sessionId: "abc",
      cwd: malicious,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: "hi" },
    });
    writeClaudeCodeSession(home, "-tmp-target", "abc", record + "\n");

    const r = runScript(["--incremental", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      GSTACK_MEMORY_INGEST_NO_WRITE: "1",
    });

    expect(r.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(false);

    rmSync(home, { recursive: true, force: true });
    rmSync(markerDir, { recursive: true, force: true });
  });
});

// ── Transcript parser via re-import of the source module ───────────────────

describe("internal: parseTranscriptJsonl + buildTranscriptPage shape", () => {
  it("parses a Claude Code JSONL session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gstack-mi-parse-"));
    const file = join(dir, "abc123.jsonl");
    const content =
      `{"type":"user","message":{"role":"user","content":"hi"},"timestamp":"2026-05-01T00:00:00Z","cwd":"/tmp/foo"}\n` +
      `{"type":"assistant","message":{"role":"assistant","content":"hello"},"timestamp":"2026-05-01T00:00:01Z"}\n`;
    writeFileSync(file, content, "utf-8");

    // Re-import via dynamic import is tricky because the script auto-runs main().
    // We instead test via shell invocation: --probe with this file should find 1 transcript.
    const home = makeTestHome();
    const projDir = join(home, ".claude", "projects", "tmp-foo");
    mkdirSync(projDir, { recursive: true });
    writeFileSync(join(projDir, "abc123.jsonl"), content, "utf-8");

    const r = runScript(["--probe", "--include-unattributed"], { HOME: home, GSTACK_HOME: join(home, ".gstack") });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Total files in window: 1");

    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("treats a truncated last line as partial (does not crash)", () => {
    const home = makeTestHome();
    const projDir = join(home, ".claude", "projects", "tmp-bar");
    mkdirSync(projDir, { recursive: true });
    // Truncated last line — JSON parse will fail on it
    const content =
      `{"type":"user","message":{"role":"user","content":"hi"},"timestamp":"2026-05-01T00:00:00Z","cwd":"/tmp/bar"}\n` +
      `{"type":"assistant","message":{"role":"assistant","content":"hello"},"timestamp":"2026-05-01T00:00:01Z"}\n` +
      `{"type":"assistant","message":{"role":"assistant","content":"this is truncat`; // no closing brace + no newline
    writeFileSync(join(projDir, "trunc.jsonl"), content, "utf-8");

    const r = runScript(["--probe", "--include-unattributed"], { HOME: home, GSTACK_HOME: join(home, ".gstack") });
    // Should not crash; should report 1 transcript
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Total files in window: 1");
    rmSync(home, { recursive: true, force: true });
  });
});

// ── --limit shortcut for smoke tests ───────────────────────────────────────

describe("gstack-memory-ingest --limit", () => {
  it("respects --limit by stopping after N writes (mocked via --probe shortcut)", () => {
    // Hermetic home: against the operator's real HOME this walked the whole
    // transcript corpus (and, post policy-parity, batch-checked its real
    // policy store), making a pure arg-parsing assertion slow and flaky.
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const r = runScript(["--probe", "--limit", "1"], { HOME: home, GSTACK_HOME: gstackHome });
    // --limit doesn't apply to probe but argument should parse without error
    expect(r.exitCode).toBe(0);
    rmSync(home, { recursive: true, force: true });
  });

  it("rejects --limit 0 with exit 1", () => {
    const r = runScript(["--probe", "--limit", "0"]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("--limit requires a positive integer");
  });
});

// ── Writer regression: batch-import via `gbrain import <dir>` ─────────────

/**
 * Stand up a fake `gbrain` shim on PATH that:
 *  - advertises `import` in `--help` output (gbrainAvailable() passes)
 *  - records `import <dir>` invocations, args, and a sample of staged files
 *  - emits a valid `--json` summary on stdout (status, imported, etc.)
 *  - optionally drops failures to a sync-failures.jsonl path (HOME/.gbrain/)
 *
 * Architecture being verified (post plan-eng-review + Codex outside-voice):
 *  - new code uses `gbrain import <stagingDir> --no-embed --json` ONE time,
 *    not `gbrain put <slug>` per file. The fixture would catch a regression
 *    to the legacy per-file loop because (a) `put` is no longer advertised,
 *    so gbrainAvailable() returns false; (b) we assert the recorded args
 *    include `import` and the dir argument.
 */
function installFakeGbrain(
  home: string,
  opts: { failingPaths?: string[]; collectNothing?: boolean } = {},
): { binDir: string; logFile: string; argsFile: string; stagingListFile: string } {
  const binDir = join(home, "fake-bin");
  mkdirSync(binDir, { recursive: true });
  const logFile = join(home, "gbrain-calls.log");
  const argsFile = join(home, "gbrain-args.log");
  const stagingListFile = join(home, "gbrain-staging-list.log");
  // Bash-side: when failingPaths is set, append matching JSONL entries to
  // ~/.gbrain/sync-failures.jsonl so D7's readNewFailures can read them.
  const failingList = (opts.failingPaths || []).join("|");
  const script = `#!/usr/bin/env bash
set -euo pipefail
LOG="${logFile}"
ARGS_LOG="${argsFile}"
STAGING_LIST="${stagingListFile}"
FAILING_LIST="${failingList}"
case "\${1:-}" in
  --help|-h)
    cat <<EOF
Usage: gbrain <command> [options]

Commands:
  import <dir>         Import markdown directory (batch, content-addressed)
  search <query>       Keyword search across pages
  ask <question>       Hybrid semantic + keyword query
EOF
    exit 0
    ;;
  import)
    DIR="\${2:-}"
    NO_EMBED=0
    JSON=0
    shift 2 || true
    for arg in "\$@"; do
      case "\$arg" in
        --no-embed) NO_EMBED=1 ;;
        --json) JSON=1 ;;
      esac
    done
    echo "import \$DIR" >> "\$LOG"
    {
      echo "dir=\$DIR no_embed=\$NO_EMBED json=\$JSON"
    } >> "\$ARGS_LOG"
    # Capture file tree from staging dir for assertion-on-shape later.
    if [ -d "\$DIR" ]; then
      ( cd "\$DIR" && find . -type f | sort ) > "\$STAGING_LIST" 2>/dev/null || true
    fi
    # If failingPaths configured, drop fake entries to sync-failures.jsonl
    # (mtime byte-offset snapshot lets the ingest's readNewFailures pick them up).
    if [ -n "\$FAILING_LIST" ]; then
      mkdir -p "\${HOME}/.gbrain"
      IFS='|' read -ra FAIL_PATHS <<< "\$FAILING_LIST"
      for p in "\${FAIL_PATHS[@]}"; do
        echo "{\\"path\\":\\"\$p\\",\\"error\\":\\"File too large\\",\\"code\\":\\"FILE_TOO_LARGE\\",\\"commit\\":\\"\\",\\"ts\\":\\"2026-05-09T22:00:00Z\\"}" >> "\${HOME}/.gbrain/sync-failures.jsonl"
      done
    fi
    # Count files in staging dir for the imported count.
    if [ -d "\$DIR" ]; then
      TOTAL=\$(find "\$DIR" -name "*.md" -type f | wc -l | tr -d ' ')
    else
      TOTAL=0
    fi
    # collectNothing: simulate gbrain walking the staging dir and finding
    # nothing — the real-world shape when .gitignore hides every staged file
    # from collect_files. Crucially this writes NO sync-failures.jsonl entry,
    # because there is no per-file failure: gbrain never saw the files.
    if [ "${opts.collectNothing ? "1" : "0"}" = "1" ]; then
      TOTAL=0
    fi
    ERRORS=0
    if [ -n "\$FAILING_LIST" ]; then
      ERRORS=\$(echo "\$FAILING_LIST" | tr '|' '\\n' | wc -l | tr -d ' ')
    fi
    IMPORTED=\$((TOTAL - ERRORS))
    if [ \$JSON -eq 1 ]; then
      echo "{\\"status\\":\\"success\\",\\"duration_s\\":0.1,\\"imported\\":\$IMPORTED,\\"skipped\\":0,\\"errors\\":\$ERRORS,\\"chunks\\":\$IMPORTED,\\"total_files\\":\$TOTAL}"
    fi
    exit 0
    ;;
  sources)
    # A4: transcript sources are registered before their first import.
    case "\${2:-}" in
      list) echo '{"sources":[]}' ;;
      add) echo "Source added: \${3:-}" ;;
    esac
    exit 0
    ;;
  put|put_page|put-page)
    # If new ingest code ever regresses to per-file puts, fail loudly so the
    # test signals a real architectural regression.
    echo "Unexpected legacy command: \$1" >&2
    exit 99
    ;;
  *)
    echo "Unknown command: \${1:-<empty>}" >&2
    exit 2
    ;;
esac
`;
  const binPath = join(binDir, "gbrain");
  writeFileSync(binPath, script, "utf-8");
  chmodSync(binPath, 0o755);
  return { binDir, logFile, argsFile, stagingListFile };
}

/**
 * Fake gitleaks for the --scan-secrets tests; returns its bin dir. `detect`
 * reports one finding when the CONTENT of the scanned file contains `marker`
 * (fixed-string), `[]` otherwise — so a test controls which bytes count as a
 * secret. `failDetect` exits non-zero like a crashed or misconfigured
 * gitleaks (scanner "error"); `failProbe` fails `gitleaks version`, which the
 * probe treats as absent (scanner "missing").
 */
function installFakeGitleaks(
  home: string,
  opts: { marker?: string; failDetect?: boolean; failProbe?: boolean },
): string {
  const binDir = join(home, "fake-gitleaks-bin");
  mkdirSync(binDir, { recursive: true });
  const script = `#!/usr/bin/env bash
if [ "\${1:-}" = "version" ]; then exit ${opts.failProbe ? 1 : 0}; fi
${opts.failDetect ? 'echo "fake gitleaks: scan failed" >&2; exit 2' : ""}
SRC=""
REPORT=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --source) SRC="$2"; shift 2 ;;
    --report-path) REPORT="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if grep -qF -- '${opts.marker ?? "no-marker-configured"}' "$SRC"; then
  echo '[{"RuleID":"fake-rule","Description":"fake finding","StartLine":1,"Match":"REDACTED","Secret":"AKIAFAKEFAKEFAKE12345"}]' > "$REPORT"
else
  echo '[]' > "$REPORT"
fi
exit 0
`;
  writeFileSync(join(binDir, "gitleaks"), script, "utf-8");
  chmodSync(join(binDir, "gitleaks"), 0o755);
  return binDir;
}

describe("gstack-memory-ingest writer (gbrain v0.20+ batch `import` interface)", () => {
  it("probes the gbrain executable directly instead of shelling through command -v", () => {
    const source = readFileSync(SCRIPT, "utf-8");

    expect(source).not.toContain('command -v gbrain');
    // v1.40.0.0: probe routes through lib/gbrain-exec.ts's execGbrainText helper
    // (codex review #4 — centralized gbrain spawn surface). Pre-v1.40 the call
    // was a direct `execFileSync("gbrain", ["--help"], ...)` inline.
    expect(source).toContain('execGbrainText(["--help"]');
  });

  it("invokes `gbrain import <dir> --no-embed --json` exactly once with hierarchical staging", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const { binDir, logFile, argsFile, stagingListFile } = installFakeGbrain(home);

    // Single Claude Code session fixture. --include-unattributed lets it
    // write even though there's no resolvable git remote in /tmp.
    const session =
      `{"type":"user","message":{"role":"user","content":"hi"},"timestamp":"2026-05-01T00:00:00Z","cwd":"/tmp/foo"}\n` +
      `{"type":"assistant","message":{"role":"assistant","content":"hello"},"timestamp":"2026-05-01T00:00:01Z"}\n`;
    writeClaudeCodeSession(home, "tmp-foo", "abc123", session);

    const r = runScript(["--bulk", "--include-unattributed", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${binDir}:${process.env.PATH || ""}`,
    });

    expect(r.exitCode).toBe(0);
    expect(existsSync(logFile)).toBe(true);

    // Verify gbrain was called exactly ONCE with import, not per-file put.
    const calls = readFileSync(logFile, "utf-8").trim().split("\n").filter(Boolean);
    expect(calls.length).toBe(1);
    expect(calls[0]).toMatch(/^import\s+\/.+\/\.staging-ingest-\d+-\d+(-src-[a-z0-9-]+)?$/);

    // Verify args: --no-embed and --json both present.
    const argDump = readFileSync(argsFile, "utf-8");
    expect(argDump).toMatch(/no_embed=1/);
    expect(argDump).toMatch(/json=1/);

    // D1 regression: staged file lives in a slug-shaped subdirectory tree
    // ("transcripts/claude-code/_unattributed/..."), not flat at the staging
    // dir root. If writeStaged ever regresses to flat layout, this fails.
    const stagedList = readFileSync(stagingListFile, "utf-8");
    expect(stagedList).toMatch(/^\.\/transcripts\/claude-code\/.+\.md$/m);
  });

  // #2353: buildTranscriptPage stored the RAW resolved remote ("" when
  // unresolvable) while the frontmatter wrote the normalized "_unattributed".
  // The policy filter fast-paths !p.git_remote, so under --include-unattributed
  // a `_unattributed → deny` policy never applied to exactly the pages it
  // names. Uses the REAL bin/gstack-gbrain-repo-policy (resolved by the client
  // relative to lib/, and seeded here through its own `set` verb) — a fake
  // echoing tiers would pass on both sides of the fix.
  it("a deny policy keyed _unattributed applies to unattributable transcripts (#2353)", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const { binDir, logFile } = installFakeGbrain(home);

    const POLICY = join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy");
    const seeded = spawnSync("bash", [POLICY, "set", "_unattributed", "deny"], {
      encoding: "utf-8",
      timeout: 30_000,
      env: { ...process.env, HOME: home, GSTACK_HOME: gstackHome },
    });
    expect(seeded.status).toBe(0);
    expect(existsSync(join(gstackHome, "gbrain-repo-policy.json"))).toBe(true);

    const session =
      `{"type":"user","message":{"role":"user","content":"hi"},"timestamp":"2026-05-01T00:00:00Z","cwd":"/tmp/foo"}\n` +
      `{"type":"assistant","message":{"role":"assistant","content":"hello"},"timestamp":"2026-05-01T00:00:01Z"}\n`;
    writeClaudeCodeSession(home, "tmp-foo", "abc123", session);

    const r = runScript(["--bulk", "--include-unattributed", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${binDir}:${process.env.PATH || ""}`,
    });

    // The only candidate page is policy-denied, so nothing may reach gbrain:
    // pre-fix, the "" remote bypassed the filter and gbrain import ran.
    expect(r.exitCode).toBe(0);
    expect(existsSync(logFile)).toBe(false);
  });

  // Silent-data-loss regression: gbrain accepts the import call, exits 0, and
  // reports imported=0 because collect_files found nothing in the staging dir
  // (real-world cause: gstack-artifacts-init writes `.gitignore = "*"` into
  // $GSTACK_HOME, and `gbrain import` honours .gitignore, so every file staged
  // under $GSTACK_HOME is invisible to it).
  //
  // No per-file failure is written to sync-failures.jsonl — gbrain never SAW
  // the files — so readNewFailures returns empty. Before the reconciliation
  // check, that made a total loss indistinguishable from success: every
  // prepared file got state-recorded as ingested and the pass reported
  // "N written". State then said "done", so no later run ever retried.
  it("refuses to advance state when gbrain imports fewer pages than were staged", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const { binDir, logFile } = installFakeGbrain(home, { collectNothing: true });

    const session =
      `{"type":"user","message":{"role":"user","content":"hi"},"timestamp":"2026-05-01T00:00:00Z","cwd":"/tmp/foo"}\n` +
      `{"type":"assistant","message":{"role":"assistant","content":"hello"},"timestamp":"2026-05-01T00:00:01Z"}\n`;
    writeClaudeCodeSession(home, "tmp-foo", "abc123", session);

    const r = runScript(["--bulk", "--include-unattributed", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${binDir}:${process.env.PATH || ""}`,
    });

    // gbrain WAS called — this is not a "gbrain missing" path.
    expect(existsSync(logFile)).toBe(true);

    // The pass must not claim success.
    expect(r.stderr).toMatch(/\[memory-ingest\] ERR:.*accounted for 0 of 1 staged page/);
    expect(r.stderr).toMatch(/Refusing to advance state/);
    expect(r.stdout).not.toMatch(/written:\s+1/);

    // The critical assertion: state must NOT mark the session ingested, or the
    // next run skips it forever and the transcript is lost silently.
    const statePath = join(gstackHome, ".transcript-ingest-state.json");
    if (existsSync(statePath)) {
      const state = JSON.parse(readFileSync(statePath, "utf-8"));
      expect(Object.keys(state.sessions || {}).length).toBe(0);
    }
  });

  // Originally landed in v1.32.0.0 (PR #1411) on the per-file `gbrain put`
  // path. Postgres rejects 0x00 in UTF-8 text columns. Some Claude Code
  // transcripts contain NUL inside user-pasted content or tool output. The
  // renderPageBody helper strips them so the staged .md never carries them
  // into gbrain. Adapted for the batch architecture: we read the staged file
  // contents instead of fake-gbrain stdin.
  it("strips NUL bytes from the staged body before gbrain import", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    // Shim that copies staging dir into stagingCopy so we can inspect the
    // exact bytes that would have been fed to gbrain.
    const binDir = join(home, "fake-bin");
    mkdirSync(binDir, { recursive: true });
    const stagingCopy = join(home, "staging-copy");
    const script = `#!/usr/bin/env bash
case "\${1:-}" in
  --help|-h) echo "Usage: gbrain <command>"; echo "Commands:"; echo "  import <dir>   Import"; exit 0 ;;
  import)
    DIR="\${2:-}"
    cp -R "\$DIR" "${stagingCopy}" 2>/dev/null || true
    if [[ " \$* " == *" --json "* ]]; then
      echo '{"status":"success","duration_s":0.1,"imported":1,"skipped":0,"errors":0,"chunks":1,"total_files":1}'
    fi
    exit 0 ;;
  sources) [ "\${2:-}" = list ] && echo '{"sources":[]}'; exit 0 ;;
  *) echo "unknown"; exit 2 ;;
esac
`;
    const binPath = join(binDir, "gbrain");
    writeFileSync(binPath, script, "utf-8");
    chmodSync(binPath, 0o755);

    // Pasted content with embedded NUL bytes in a few shapes:
    //  - inline mid-token: abc\x00def
    //  - at start of a line
    //  - at end of a line
    //  - back-to-back run
    const dirty =
      `abc\x00def hello\x00\x00world\nleading\x00line\nline-trailing\x00\nclean line\n`;
    const session =
      `{"type":"user","message":{"role":"user","content":${JSON.stringify(dirty)}},"timestamp":"2026-05-01T00:00:00Z","cwd":"/tmp/nul-test"}\n` +
      `{"type":"assistant","message":{"role":"assistant","content":"ok"},"timestamp":"2026-05-01T00:00:01Z"}\n`;
    writeClaudeCodeSession(home, "tmp-nul-test", "nul123", session);

    const r = runScript(["--bulk", "--include-unattributed", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${binDir}:${process.env.PATH || ""}`,
    });

    expect(r.exitCode).toBe(0);
    expect(existsSync(stagingCopy)).toBe(true);
    const findMd = spawnSync("find", [stagingCopy, "-name", "*.md", "-type", "f"], {
      encoding: "utf-8",
      timeout: 30_000,
    });
    const mdPaths = (findMd.stdout || "").trim().split("\n").filter(Boolean);
    expect(mdPaths.length).toBeGreaterThan(0);
    const body = readFileSync(mdPaths[0], "utf-8");

    // The body that gbrain will read MUST NOT contain any 0x00 byte.
    expect(body.includes("\x00")).toBe(false);
    // But the surrounding content should survive intact — we strip NUL only.
    expect(body).toContain("abcdef");
    expect(body).toContain("helloworld");
    expect(body).toContain("leadingline");
    expect(body).toContain("line-trailing");
    expect(body).toContain("clean line");

    rmSync(home, { recursive: true, force: true });
  });

  it("injects title/type/tags into the staged page's YAML frontmatter", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    // This shim sleeps long enough to let us read the staging dir mid-run.
    // Easier path: intercept by copying the staging dir before gbrain exits.
    const binDir = join(home, "fake-bin");
    mkdirSync(binDir, { recursive: true });
    const stagingCopy = join(home, "staging-copy");
    const script = `#!/usr/bin/env bash
case "\${1:-}" in
  --help|-h) echo "Usage: gbrain <command>"; echo "Commands:"; echo "  import <dir>   Import"; exit 0 ;;
  import)
    DIR="\${2:-}"
    cp -R "\$DIR" "${stagingCopy}" 2>/dev/null || true
    # Emit valid --json output
    if [[ " \$* " == *" --json "* ]]; then
      echo '{"status":"success","duration_s":0.1,"imported":1,"skipped":0,"errors":0,"chunks":1,"total_files":1}'
    fi
    exit 0 ;;
  sources) [ "\${2:-}" = list ] && echo '{"sources":[]}'; exit 0 ;;
  *) echo "unknown"; exit 2 ;;
esac
`;
    const binPath = join(binDir, "gbrain");
    writeFileSync(binPath, script, "utf-8");
    chmodSync(binPath, 0o755);

    const session =
      `{"type":"user","message":{"role":"user","content":"hi"},"timestamp":"2026-05-01T00:00:00Z","cwd":"/tmp/foo"}\n` +
      `{"type":"assistant","message":{"role":"assistant","content":"hello"},"timestamp":"2026-05-01T00:00:01Z"}\n`;
    writeClaudeCodeSession(home, "tmp-foo", "abc123", session);

    const r = runScript(["--bulk", "--include-unattributed", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${binDir}:${process.env.PATH || ""}`,
    });
    expect(r.exitCode).toBe(0);
    expect(existsSync(stagingCopy)).toBe(true);

    // Find the staged .md file; assert frontmatter has title/type/tags.
    // (The exact slug path varies with the staging dir generation, so we
    // walk to find a .md and read its head.)
    const findMd = spawnSync("find", [stagingCopy, "-name", "*.md", "-type", "f"], {
      encoding: "utf-8",
      timeout: 30_000,
    });
    const mdPaths = (findMd.stdout || "").trim().split("\n").filter(Boolean);
    expect(mdPaths.length).toBeGreaterThan(0);
    const body = readFileSync(mdPaths[0], "utf-8");
    expect(body).toContain("---");
    expect(body).toMatch(/title:\s/);
    expect(body).toMatch(/type:\s+transcript/);
    expect(body).toMatch(/tags:/);

    rmSync(home, { recursive: true, force: true });
  });

  it("D7: files listed in ~/.gbrain/sync-failures.jsonl are NOT recorded in state", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    // Write TWO sessions so we can verify one lands and the other doesn't.
    const sessionA =
      `{"type":"user","message":{"role":"user","content":"a"},"timestamp":"2026-05-01T00:00:00Z","cwd":"/tmp/foo"}\n` +
      `{"type":"assistant","message":{"role":"assistant","content":"a"},"timestamp":"2026-05-01T00:00:01Z"}\n`;
    const sessionB =
      `{"type":"user","message":{"role":"user","content":"b"},"timestamp":"2026-05-02T00:00:00Z","cwd":"/tmp/bar"}\n` +
      `{"type":"assistant","message":{"role":"assistant","content":"b"},"timestamp":"2026-05-02T00:00:01Z"}\n`;
    writeClaudeCodeSession(home, "tmp-foo", "aaaa", sessionA);
    writeClaudeCodeSession(home, "tmp-bar", "bbbb", sessionB);

    // Configure fake gbrain to "fail" the second session's staged path.
    // The staging-dir-relative path is "transcripts/claude-code/...bbbb.md"
    // (Codex sessions take a different prefix). We use a wildcard via the
    // last segment matching the session id.
    // The fake matches a literal path against the staging-list it captures,
    // but since we can't know the exact path ahead of time, we let the
    // ingest run once normally, inspect the staging list, then set HOME
    // .gbrain/sync-failures.jsonl manually. Simpler: cause the SHA-id
    // session-id segment to be in the failing list directly — gbrain's
    // failure record uses the staging-relative path.
    // Easiest: write a sync-failures.jsonl pre-existing that we OVERWRITE
    // after the ingest starts. To keep this deterministic without timing,
    // we run a passthrough fake that itself writes the failure entry.
    const binDir = join(home, "fake-bin");
    mkdirSync(binDir, { recursive: true });
    const script = `#!/usr/bin/env bash
case "\${1:-}" in
  --help|-h) echo "Usage: gbrain"; echo "Commands:"; echo "  import <dir>   Import"; exit 0 ;;
  import)
    DIR="\${2:-}"
    # Pick the SECOND .md found in the staging dir and mark it failed in
    # ~/.gbrain/sync-failures.jsonl using the dir-relative path. The first
    # one lands cleanly.
    mkdir -p "\${HOME}/.gbrain"
    REL=\$(cd "\$DIR" && find . -name "*.md" -type f | sed 's|^\\./||' | sort | tail -1)
    if [ -n "\$REL" ]; then
      echo "{\\"path\\":\\"\$REL\\",\\"error\\":\\"File too large\\",\\"code\\":\\"FILE_TOO_LARGE\\",\\"commit\\":\\"\\",\\"ts\\":\\"2026-05-09T22:00:00Z\\"}" >> "\${HOME}/.gbrain/sync-failures.jsonl"
    fi
    if [[ " \$* " == *" --json "* ]]; then
      echo '{"status":"success","duration_s":0.1,"imported":1,"skipped":0,"errors":1,"chunks":1,"total_files":2}'
    fi
    exit 0 ;;
  sources) [ "\${2:-}" = list ] && echo '{"sources":[]}'; exit 0 ;;
  *) echo "unknown"; exit 2 ;;
esac
`;
    const binPath = join(binDir, "gbrain");
    writeFileSync(binPath, script, "utf-8");
    chmodSync(binPath, 0o755);

    const r = runScript(["--bulk", "--include-unattributed", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${binDir}:${process.env.PATH || ""}`,
    });
    expect(r.exitCode).toBe(0);

    // State file should have exactly 1 session entry (the non-failed one).
    const statePath = join(gstackHome, ".transcript-ingest-state.json");
    expect(existsSync(statePath)).toBe(true);
    const state = JSON.parse(readFileSync(statePath, "utf-8"));
    const sessionPaths = Object.keys(state.sessions || {});
    expect(sessionPaths.length).toBe(1);

    rmSync(home, { recursive: true, force: true });
  });

  it("emits ERR with system_error and exits non-zero when gbrain CLI is missing the `import` subcommand", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    // Fake gbrain that advertises ONLY `put` (legacy) — no `import`.
    const binDir = join(home, "legacy-bin");
    mkdirSync(binDir, { recursive: true });
    const script = `#!/usr/bin/env bash
case "\${1:-}" in
  --help|-h) echo "Commands:"; echo "  put <slug>    Write a page (legacy)"; exit 0 ;;
  *) echo "Unknown command: \$1" >&2; exit 2 ;;
esac
`;
    const binPath = join(binDir, "gbrain");
    writeFileSync(binPath, script, "utf-8");
    chmodSync(binPath, 0o755);

    const session =
      `{"type":"user","message":{"role":"user","content":"hi"},"timestamp":"2026-05-01T00:00:00Z","cwd":"/tmp/bar"}\n`;
    writeClaudeCodeSession(home, "tmp-bar", "def456", session);

    const r = runScript(["--bulk", "--include-unattributed"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${binDir}:${process.env.PATH || ""}`,
    });

    // D6: system_error sets non-zero exit; orchestrator marks ERR.
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(/\[memory-ingest\] ERR:.*missing `import` subcommand|gbrain CLI not in PATH/);

    rmSync(home, { recursive: true, force: true });
  });

  it("--scan-secrets opt-in: skips files with gitleaks findings, lets clean files through", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const { binDir } = installFakeGbrain(home);

    // Fake gitleaks: reports a finding for any scanned page containing
    // "dirty", clean for everything else. The fake-gbrain shim doesn't
    // interfere — gitleaks is invoked from preparePages before staging.
    const fakeGitleaksDir = installFakeGitleaks(home, { marker: "dirty" });

    // Two sessions: one "clean", one "dirty" (its message text is "dirty",
    // so its rendered page draws a finding from the fake gitleaks).
    const sessionA =
      `{"type":"user","message":{"role":"user","content":"clean"},"timestamp":"2026-05-01T00:00:00Z","cwd":"/tmp/foo"}\n`;
    const sessionB =
      `{"type":"user","message":{"role":"user","content":"dirty"},"timestamp":"2026-05-02T00:00:00Z","cwd":"/tmp/bar"}\n`;
    writeClaudeCodeSession(home, "tmp-foo", "cleansess123", sessionA);
    // Force the path to contain the "dirty" marker.
    writeClaudeCodeSession(home, "tmp-dirty-bar", "dirtysess456", sessionB);

    // Run with --scan-secrets enabled. Combine the fake gitleaks bin
    // before fake-gbrain in PATH so both shims resolve.
    const r = runScript(["--bulk", "--include-unattributed", "--scan-secrets"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${fakeGitleaksDir}:${binDir}:${process.env.PATH || ""}`,
    });

    expect(r.exitCode).toBe(0);
    // Bulk report shows skipped (secret-scan) >= 1
    expect(r.stdout).toMatch(/skipped \(secret-scan\):\s+1/);
    // Stderr from the secret-scan match path (printed when !quiet) includes the dirty path's basename.
    // Match generously: any occurrence of "secret-scan match" line.
    expect(r.stderr + r.stdout).toMatch(/secret-scan match/);

    rmSync(home, { recursive: true, force: true });
  });

  // The scan used to run on the raw .jsonl. gitleaks' assignment rules don't
  // match across a JSON-escaped quote, so a quoted secret in a transcript
  // (`KEY=\"v\"` on disk) scanned clean, then was imported as `KEY="v"`, the
  // form the rules do match (seen on real Codex sessions: pages flagged
  // linkedin-client-secret / generic-api-key whose .jsonl had scanned clean).
  // The fake flags only the unescaped form, as real gitleaks does.
  it("--scan-secrets scans the rendered page, not the raw .jsonl", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const { binDir, stagingListFile } = installFakeGbrain(home);
    const marker = 'SYNTHETIC_TOKEN="';
    const fakeGitleaksDir = installFakeGitleaks(home, { marker });

    const ts = "2026-05-03T00:00:00Z";
    const codexFile = writeCodexSession(
      home,
      "2026-05-03",
      [
        { timestamp: ts, type: "session_meta", payload: { id: "sess-escaped", cwd: "/tmp/codex-app" } },
        {
          timestamp: ts,
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: `wire up auth:\n${marker}not-a-real-value"` }],
          },
        },
      ].map((rec) => JSON.stringify(rec)).join("\n") + "\n",
    );
    // Premise: on disk the quote is escaped, so the raw file has no marker.
    expect(readFileSync(codexFile, "utf-8")).not.toContain(marker);
    writeClaudeCodeSession(
      home,
      "tmp-foo",
      "cleansess123",
      `{"type":"user","message":{"role":"user","content":"clean"},"timestamp":"2026-05-01T00:00:00Z","cwd":"/tmp/foo"}\n`,
    );

    const r = runScript(["--bulk", "--include-unattributed", "--scan-secrets"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${fakeGitleaksDir}:${binDir}:${process.env.PATH || ""}`,
    });

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/skipped \(secret-scan\):\s+1/);
    expect(r.stderr).toMatch(/\[secret-scan match\] .*\/\.codex\/sessions\/.+\.jsonl/);
    // Only the clean session reached gbrain import.
    const staged = readFileSync(stagingListFile, "utf-8");
    expect(staged).toMatch(/^\.\/transcripts\/claude-code\/.+\.md$/m);
    expect(staged).not.toContain("transcripts/codex/");

    rmSync(home, { recursive: true, force: true });
  });

  // "Could not scan" comes back as an empty findings list with scanner
  // "error" (gitleaks exited non-zero, overflowed the 16MB maxBuffer on a
  // file with many findings, or printed an unparseable report) or "missing"
  // (absent, unusable, or too slow to answer). The gate used to skip only on
  // scanner "gitleaks" with findings, so both let files in unscanned.
  for (const [label, opts, scanner] of [
    ["gitleaks fails mid-scan", { failDetect: true }, "error"],
    ["gitleaks is unusable", { failProbe: true }, "missing"],
  ] as const) {
    it(`--scan-secrets fails closed when ${label} (scanner ${scanner})`, () => {
      const home = makeTestHome();
      const gstackHome = join(home, ".gstack");
      mkdirSync(gstackHome, { recursive: true });
      const { binDir, logFile } = installFakeGbrain(home);
      const fakeGitleaksDir = installFakeGitleaks(home, opts);
      writeClaudeCodeSession(
        home,
        "tmp-foo",
        "cleansess123",
        `{"type":"user","message":{"role":"user","content":"clean"},"timestamp":"2026-05-01T00:00:00Z","cwd":"/tmp/foo"}\n`,
      );

      const r = runScript(["--bulk", "--include-unattributed", "--scan-secrets"], {
        HOME: home,
        GSTACK_HOME: gstackHome,
        PATH: `${fakeGitleaksDir}:${binDir}:${process.env.PATH || ""}`,
      });

      expect(r.exitCode).toBe(0);
      expect(r.stdout).toMatch(/written:\s+0/);
      expect(r.stdout).toMatch(/skipped \(secret-scan\):\s+1/);
      expect(r.stderr).toContain(`[secret-scan ${scanner}]`);
      // Nothing was prepared, so gbrain import never ran.
      expect(existsSync(logFile)).toBe(false);

      rmSync(home, { recursive: true, force: true });
    });
  }
});

// #2105: current Codex rollout records are
// { type: 'response_item', payload: { type: 'message', role, content: [...] } }
// — the legacy payload.message branch never fired on them, so every Codex
// session imported as an empty shell (message_count: 0, 243/243 on the
// reporting machine).
describe("#2105 codex response_item rollout shape", () => {
  it("extracts messages from response_item records", async () => {
    const { parseTranscriptJsonl } = await import("../bin/gstack-memory-ingest");
    const dir = mkdtempSync(join(tmpdir(), "ingest-2105-"));
    const file = join(dir, "rollout-2026-06-01.jsonl");
    writeFileSync(file, [
      JSON.stringify({ type: "session_meta", payload: { id: "s1", cwd: "/tmp/x" }, timestamp: "2026-06-01T00:00:00Z" }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hello codex" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello human" }] } }),
      // Non-message response_items must not count as messages.
      JSON.stringify({ type: "response_item", payload: { type: "reasoning", summary: [] } }),
    ].join("\n") + "\n");

    const parsed = parseTranscriptJsonl(file)!;
    expect(parsed).not.toBeNull();
    expect(parsed.agent).toBe("codex");
    expect(parsed.message_count).toBe(2);
    expect(parsed.body).toContain("## User\n\nhello codex");
    expect(parsed.body).toContain("## Assistant\n\nhello human");
    rmSync(dir, { recursive: true, force: true });
  });

  it("legacy payload.message shape still parses", async () => {
    const { parseTranscriptJsonl } = await import("../bin/gstack-memory-ingest");
    const dir = mkdtempSync(join(tmpdir(), "ingest-2105-legacy-"));
    const file = join(dir, "rollout-legacy.jsonl");
    writeFileSync(file, [
      JSON.stringify({ type: "session_meta", payload: { id: "s2", cwd: "/tmp/y" }, timestamp: "2026-06-01T00:00:00Z" }),
      JSON.stringify({ payload: { message: { role: "user", content: "old shape" } } }),
    ].join("\n") + "\n");

    const parsed = parseTranscriptJsonl(file)!;
    expect(parsed.message_count).toBe(1);
    expect(parsed.body).toContain("## User\n\nold shape");
    rmSync(dir, { recursive: true, force: true });
  });
});

// ── #2394: --probe counts post-attribution, matching what --bulk would write ─

describe("#2394: probe applies the same attribution gate as prepare", () => {
  function makeAttributableCwd(home: string): string {
    const repo = join(home, "work", "attributable-repo");
    mkdirSync(repo, { recursive: true });
    spawnSync("git", ["-C", repo, "init", "-q"], { encoding: "utf-8", timeout: 30_000 });
    spawnSync("git", ["-C", repo, "remote", "add", "origin", "https://github.com/foo/bar.git"], { encoding: "utf-8", timeout: 30_000 });
    isolateGitRemote(repo, "https://github.com/foo/bar.git");
    return repo;
  }

  function writeMixedCorpus(home: string): void {
    const attributableCwd = makeAttributableCwd(home);
    const ts = new Date().toISOString();
    writeClaudeCodeSession(
      home, "work-attributable", "attr1",
      `{"type":"user","message":{"role":"user","content":"hello"},"timestamp":"${ts}","cwd":"${attributableCwd.replace(/\\/g, "\\\\")}"}\n`,
    );
    writeClaudeCodeSession(
      home, "tmp-nowhere", "unattr1",
      `{"type":"user","message":{"role":"user","content":"hello"},"timestamp":"${ts}","cwd":"${join(home, "not-a-repo").replace(/\\/g, "\\\\")}"}\n`,
    );
    mkdirSync(join(home, "not-a-repo"), { recursive: true });
  }

  it("probe reports post-attribution counts and names what it skipped", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    writeMixedCorpus(home);

    const r = runScript(["--probe"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    // Post-attribution: only the transcript whose cwd resolves to a remote.
    expect(r.stdout).toContain("Total files in window: 1");
    // The excluded remainder is visible, never silent.
    expect(r.stdout).toContain("Skipped (unattributed): 1");
    rmSync(home, { recursive: true, force: true });
  });

  it("--include-unattributed restores raw counts", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    writeMixedCorpus(home);

    const r = runScript(["--probe", "--include-unattributed"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Total files in window: 2");
    rmSync(home, { recursive: true, force: true });
  });

  it("parity: probe post-attribution count equals what prepare actually processes", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    writeMixedCorpus(home);

    const probe = runScript(["--probe"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(probe.exitCode).toBe(0);
    const probeNew = Number((probe.stdout.match(/New \(never ingested\):\s+(\d+)/) || [])[1]);
    expect(probeNew).toBe(1);

    // Same stage on the ingest side: the transcripts that reach the import
    // step (written + failed) are exactly the ones that passed the shared
    // attribution gate in preparePages. No gbrain is configured in this
    // hermetic env, so the attributable transcript FAILS at import — that is
    // fine: parity is a prepare-stage invariant (probe post-attribution ==
    // prepare post-attribution), deliberately NOT == final written (#2394).
    const inc = runScript(["--incremental", "--quiet"], { HOME: home, GSTACK_HOME: gstackHome });
    const m = inc.stderr.match(/(\d+) written, (\d+) failed/) || inc.stdout.match(/(\d+) written, (\d+) failed/);
    expect(m).not.toBeNull();
    const reachedImport = Number(m![1]) + Number(m![2]);
    expect(reachedImport).toBe(probeNew);
    rmSync(home, { recursive: true, force: true });
  });

  it("a multi-MB transcript is still classified correctly (bounded probe read)", () => {
    // The probe reads a BOUNDED 256KB prefix, never the whole file (plan C7).
    // The cwd sits on the first line; >1MB of filler follows. Classification
    // must come out attributable — and stay cheap on real multi-MB corpora.
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const attributableCwd = join(home, "work", "attributable-repo");
    mkdirSync(attributableCwd, { recursive: true });
    spawnSync("git", ["-C", attributableCwd, "init", "-q"], { encoding: "utf-8", timeout: 30_000 });
    spawnSync("git", ["-C", attributableCwd, "remote", "add", "origin", "https://github.com/foo/bar.git"], { encoding: "utf-8", timeout: 30_000 });
    isolateGitRemote(attributableCwd, "https://github.com/foo/bar.git");

    const ts = new Date().toISOString();
    const cwdLine = `{"type":"user","message":{"role":"user","content":"hello"},"timestamp":"${ts}","cwd":"${attributableCwd.replace(/\\/g, "\\\\")}"}\n`;
    const filler = `{"type":"assistant","message":{"role":"assistant","content":"${"x".repeat(1000)}"}}\n`;
    const body = cwdLine + filler.repeat(1100); // > 1MB after the cwd line
    expect(body.length).toBeGreaterThan(1024 * 1024);
    writeClaudeCodeSession(home, "work-attributable", "big1", body);

    const r = runScript(["--probe"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Total files in window: 1");
    expect(r.stdout).not.toContain("Skipped (unattributed)");
    rmSync(home, { recursive: true, force: true });
  });

  it("Codex format: session_meta cwd attributes the transcript in the probe", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const attributableCwd = makeAttributableCwd(home);
    const today = new Date();
    const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    const session = `{"type":"session_meta","payload":{"id":"sess-meta-cwd","cwd":"${attributableCwd.replace(/\\/g, "\\\\")}"},"timestamp":"${today.toISOString()}"}\n`;
    writeCodexSession(home, ymd, session);

    const r = runScript(["--probe"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Total files in window: 1");
    expect(r.stdout).not.toContain("Skipped (unattributed)");
    rmSync(home, { recursive: true, force: true });
  });

  it("parity: a Codex cwd appearing only on a LATER record is unattributed in probe AND prepare", () => {
    // parseTranscriptJsonl reads Codex cwd from the session_meta FIRST record
    // ONLY. The probe mirrors those exact rules — the pre-fix probe scanned
    // every line for any cwd and DIVERGED on this shape (probe said
    // attributable, prepare said not).
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const attributableCwd = makeAttributableCwd(home);
    const today = new Date();
    const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    const session =
      `{"type":"session_meta","payload":{"id":"sess-late-cwd"},"timestamp":"${today.toISOString()}"}\n` +
      `{"type":"response_item","payload":{"type":"message","role":"user","content":[{"text":"hi"}]},"cwd":"${attributableCwd.replace(/\\/g, "\\\\")}"}\n`;
    writeCodexSession(home, ymd, session);

    const probe = runScript(["--probe"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(probe.exitCode).toBe(0);
    expect(probe.stdout).toContain("Total files in window: 0");
    expect(probe.stdout).toContain("Skipped (unattributed): 1");

    // Prepare agrees: nothing reaches the import stage (written + failed = 0)
    // and the skip is attributed to the same gate.
    const inc = runScript(["--incremental"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(inc.exitCode).toBe(0);
    const written = Number((inc.stdout.match(/written:\s+(\d+)/) || [])[1]);
    const failed = Number((inc.stdout.match(/failed:\s+(\d+)/) || [])[1]);
    const unattrib = Number((inc.stdout.match(/skipped \(unattrib\):\s+(\d+)/) || [])[1]);
    expect(written + failed).toBe(0);
    expect(unattrib).toBe(1);
    rmSync(home, { recursive: true, force: true });
  });
});

// ── #2392: transcript ingest honors the per-remote trust policy ─────────────
//
// The same store the code-import gate honors (bin/gstack-gbrain-sync.ts):
// tier `deny` and `read-only` transcripts are skipped with their own counters;
// a store that EXISTS but can't be read is a hard error before any writes
// (never a silent bypass of a set policy); no store at all = zero policy work.
// The policy store is seeded through the REAL bin/gstack-gbrain-repo-policy
// script (its `set` verb owns the file schema + URL normalization).

describe("#2392: transcript ingest honors per-remote trust policy", () => {
  const POLICY_BIN = join(import.meta.dir, "..", "bin", "gstack-gbrain-repo-policy");

  /** Attributable temp git repo whose origin points at `remoteUrl`. */
  function makeRepoWithRemote(home: string, name: string, remoteUrl: string): string {
    const repo = join(home, "work", name);
    mkdirSync(repo, { recursive: true });
    spawnSync("git", ["-C", repo, "init", "-q"], { encoding: "utf-8", timeout: 30_000 });
    spawnSync("git", ["-C", repo, "remote", "add", "origin", remoteUrl], { encoding: "utf-8", timeout: 30_000 });
    isolateGitRemote(repo, remoteUrl);
    return repo;
  }

  function writeSessionForRepo(home: string, projectName: string, sessionId: string, cwd: string): void {
    const record = JSON.stringify({
      type: "user",
      message: { role: "user", content: `hello from ${sessionId}` },
      timestamp: new Date().toISOString(),
      cwd,
    });
    writeClaudeCodeSession(home, projectName, sessionId, record + "\n");
  }

  function setPolicy(gstackHome: string, url: string, tier: string): void {
    const r = spawnSync(POLICY_BIN, ["set", url, tier], {
      encoding: "utf-8",
      timeout: 30_000,
      env: { ...process.env, GSTACK_HOME: gstackHome },
    });
    expect(r.status).toBe(0);
  }

  function stateSessions(gstackHome: string): string[] {
    const statePath = join(gstackHome, ".transcript-ingest-state.json");
    if (!existsSync(statePath)) return [];
    return Object.keys(JSON.parse(readFileSync(statePath, "utf-8")).sessions || {});
  }

  it("(a) deny remote's transcript is skipped and counted as skipped_policy_deny", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const { binDir, logFile } = installFakeGbrain(home);

    const denyCwd = makeRepoWithRemote(home, "denied", "https://github.com/denyme/denied.git");
    const okCwd = makeRepoWithRemote(home, "allowed", "https://github.com/okorg/okrepo.git");
    writeSessionForRepo(home, "work-denied", "denysess1", denyCwd);
    writeSessionForRepo(home, "work-allowed", "oksess1", okCwd);
    setPolicy(gstackHome, "https://github.com/denyme/denied.git", "deny");

    const r = runScript(["--bulk", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${binDir}:${process.env.PATH || ""}`,
    });

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/written:\s+1/);
    expect(r.stdout).toMatch(/skipped \(policy deny\):\s+1/);
    expect(r.stdout).not.toMatch(/skipped \(policy read-only\)/);

    // Only the allowed session was imported + state-recorded.
    expect(existsSync(logFile)).toBe(true);
    const sessions = stateSessions(gstackHome);
    expect(sessions.length).toBe(1);
    expect(sessions[0]).toContain("oksess1");

    rmSync(home, { recursive: true, force: true });
  });

  it("(b) read-only remote's transcript is skipped and counted as skipped_policy_readonly", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const { binDir } = installFakeGbrain(home);

    const roCwd = makeRepoWithRemote(home, "readonly", "https://github.com/roorg/rorepo.git");
    const okCwd = makeRepoWithRemote(home, "allowed", "https://github.com/okorg/okrepo.git");
    writeSessionForRepo(home, "work-readonly", "rosess1", roCwd);
    writeSessionForRepo(home, "work-allowed", "oksess1", okCwd);
    setPolicy(gstackHome, "https://github.com/roorg/rorepo.git", "read-only");

    const r = runScript(["--bulk", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${binDir}:${process.env.PATH || ""}`,
    });

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/written:\s+1/);
    expect(r.stdout).toMatch(/skipped \(policy read-only\):\s+1/);
    const sessions = stateSessions(gstackHome);
    expect(sessions.length).toBe(1);
    expect(sessions[0]).toContain("oksess1");

    rmSync(home, { recursive: true, force: true });
  });

  it("(c) read-write remote's transcript is ingested (reaches gbrain import)", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const { binDir, logFile } = installFakeGbrain(home);

    const rwCwd = makeRepoWithRemote(home, "readwrite", "https://github.com/rworg/rwrepo.git");
    writeSessionForRepo(home, "work-readwrite", "rwsess1", rwCwd);
    setPolicy(gstackHome, "https://github.com/rworg/rwrepo.git", "read-write");

    const r = runScript(["--bulk", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${binDir}:${process.env.PATH || ""}`,
    });

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/written:\s+1/);
    expect(r.stdout).not.toMatch(/skipped \(policy/);
    // gbrain import ran exactly once — the page reached the import stage.
    const calls = readFileSync(logFile, "utf-8").trim().split("\n").filter(Boolean);
    expect(calls.length).toBe(1);
    expect(stateSessions(gstackHome).length).toBe(1);

    rmSync(home, { recursive: true, force: true });
  });

  it("(d) corrupted store: hard error before any writes, message names recovery", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const { binDir, logFile } = installFakeGbrain(home);

    const cwd = makeRepoWithRemote(home, "somerepo", "https://github.com/some/repo.git");
    writeSessionForRepo(home, "work-somerepo", "somesess1", cwd);
    // Corrupt store — the batch verb refuses (exit 2), the client classifies
    // `unreadable`, and ingest must abort rather than bypass a set policy.
    writeFileSync(join(gstackHome, "gbrain-repo-policy.json"), "not valid json{", "utf-8");

    const r = runScript(["--bulk", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${binDir}:${process.env.PATH || ""}`,
    });

    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(/\[memory-ingest\] ERR:.*repo policy store exists/);
    expect(r.stderr).toContain("gstack-gbrain-repo-policy list");
    expect(r.stderr).toContain("/setup-gbrain");
    // Nothing written: no gbrain import call, no state file, store untouched.
    expect(existsSync(logFile)).toBe(false);
    expect(stateSessions(gstackHome).length).toBe(0);
    expect(readFileSync(join(gstackHome, "gbrain-repo-policy.json"), "utf-8")).toBe("not valid json{");

    rmSync(home, { recursive: true, force: true });
  });

  it("(e) no store at all: no policy filtering, transcript ingests normally", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const { binDir } = installFakeGbrain(home);

    const cwd = makeRepoWithRemote(home, "freerepo", "https://github.com/free/repo.git");
    writeSessionForRepo(home, "work-freerepo", "freesess1", cwd);

    const r = runScript(["--bulk", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${binDir}:${process.env.PATH || ""}`,
    });

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/written:\s+1/);
    expect(r.stdout).not.toMatch(/skipped \(policy/);
    expect(stateSessions(gstackHome).length).toBe(1);

    rmSync(home, { recursive: true, force: true });
  });

  it("a deny on any of several origin URLs skips the transcript", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const { binDir, logFile } = installFakeGbrain(home);
    const repo = makeRepoWithRemote(home, "several", "https://github.com/acme/first.git");
    for (const name of ["denied", "last"]) expect(spawnSync("git", ["-C", repo, "remote", "set-url", "--add", "origin", `https://github.com/acme/${name}.git`], { timeout: 10_000 }).status).toBe(0);
    writeSessionForRepo(home, "work-several", "several1", repo);
    setPolicy(gstackHome, "https://github.com/acme/denied.git", "deny");
    const r = runScript(["--bulk"], { HOME: home, GSTACK_HOME: gstackHome, PATH: `${binDir}:${process.env.PATH || ""}` });
    expect(r.stdout).toMatch(/skipped \(policy deny\):\s+1/);
    expect(existsSync(logFile) ? readFileSync(logFile, "utf-8") : "").not.toContain("import ");
    writeFileSync(join(gstackHome, "gbrain-repo-policy.json"), JSON.stringify({ "github.com/acme/denied": "deny", "github.com/acme/last": "damaged" }));
    expect(runScript(["--bulk"], { HOME: home, GSTACK_HOME: gstackHome, PATH: `${binDir}:${process.env.PATH || ""}` }).stderr).toContain("the policy store could not be read");
    expect(existsSync(logFile) ? readFileSync(logFile, "utf-8") : "").not.toContain("import ");
    rmSync(home, { recursive: true, force: true });
  });

  it("(f) probe policy parity: a denied remote's transcript lands in skipped_policy_deny, not new_count", () => {
    // --probe used to count policy-denied transcripts as ingestible (it only
    // applied attribution), so its numbers overstated what --bulk would write.
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    const denyCwd = makeRepoWithRemote(home, "denied", "https://github.com/denyme/denied.git");
    writeSessionForRepo(home, "work-denied", "denysess1", denyCwd);
    setPolicy(gstackHome, "https://github.com/denyme/denied.git", "deny");

    const r = runScript(["--probe"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Total files in window: 0");
    expect(r.stdout).toMatch(/New \(never ingested\):\s+0/);
    expect(r.stdout).toMatch(/Skipped \(policy deny\):\s+1/);
    expect(r.stdout).not.toMatch(/Skipped \(policy read-only\)/);
    rmSync(home, { recursive: true, force: true });
  });

  it("(g) probe policy parity: a read-only remote's transcript lands in skipped_policy_readonly", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });

    const roCwd = makeRepoWithRemote(home, "readonly", "https://github.com/roorg/rorepo.git");
    writeSessionForRepo(home, "work-readonly", "rosess1", roCwd);
    setPolicy(gstackHome, "https://github.com/roorg/rorepo.git", "read-only");

    const r = runScript(["--probe"], { HOME: home, GSTACK_HOME: gstackHome });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Total files in window: 0");
    expect(r.stdout).toMatch(/Skipped \(policy read-only\):\s+1/);
    rmSync(home, { recursive: true, force: true });
  });

  it("(h) --limit counts policy-PERMITTED pages only: a denied-first corpus still writes the allowed page", () => {
    // Walk order is deterministic here: Claude Code projects are walked
    // BEFORE Codex sessions (walkAllSources), so the DENIED transcript is
    // prepared first. Pre-fix, --limit 1 was applied to the unfiltered
    // prepared array — the denied record consumed the limit and the permitted
    // one starved (written: 0).
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    const { binDir } = installFakeGbrain(home);

    const denyCwd = makeRepoWithRemote(home, "denied", "https://github.com/denyme/denied.git");
    writeSessionForRepo(home, "work-denied", "denysess1", denyCwd); // Claude Code: walked first
    const okCwd = makeRepoWithRemote(home, "allowed", "https://github.com/okorg/okrepo.git");
    const today = new Date();
    const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    writeCodexSession(
      home, ymd,
      `{"type":"session_meta","payload":{"id":"oksess-codex","cwd":"${okCwd.replace(/\\/g, "\\\\")}"},"timestamp":"${today.toISOString()}"}\n`,
    );
    setPolicy(gstackHome, "https://github.com/denyme/denied.git", "deny");

    const r = runScript(["--bulk", "--quiet", "--limit", "1"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${binDir}:${process.env.PATH || ""}`,
    });

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/written:\s+1/);
    expect(r.stdout).toMatch(/skipped \(policy deny\):\s+1/);
    // The page that landed is the PERMITTED one (the Codex session), not
    // whichever record happened to be walked first.
    const sessions = stateSessions(gstackHome);
    expect(sessions.length).toBe(1);
    expect(sessions[0]).toContain("rollout-");

    rmSync(home, { recursive: true, force: true });
  });

  it("artifacts are never policy-filtered, even when their project's remote is denied", () => {
    const home = makeTestHome();
    const gstackHome = join(home, ".gstack");
    mkdirSync(join(gstackHome, "projects", "denyme-denied"), { recursive: true });
    const { binDir } = installFakeGbrain(home);

    // A learning artifact under a project slug matching a denied remote —
    // the policy is keyed by git remote, which artifacts don't have.
    writeFileSync(join(gstackHome, "projects", "denyme-denied", "learnings.jsonl"), '{"key":"a","insight":"b"}\n');
    setPolicy(gstackHome, "https://github.com/denyme/denied.git", "deny");

    const r = runScript(["--bulk", "--quiet"], {
      HOME: home,
      GSTACK_HOME: gstackHome,
      PATH: `${binDir}:${process.env.PATH || ""}`,
    });

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/written:\s+1/);
    expect(r.stdout).not.toMatch(/skipped \(policy/);

    rmSync(home, { recursive: true, force: true });
  });
});

// ── HARN-204: Claude Code and Codex config-root overrides ─────────────────

describe("transcript roots honor CLAUDE_CONFIG_DIR and CODEX_HOME", () => {
  const CLAUDE_SESSION =
    `{"type":"user","message":{"role":"user","content":"hi"},"timestamp":"2026-05-01T00:00:00Z","cwd":"/tmp/foo"}\n` +
    `{"type":"assistant","message":{"role":"assistant","content":"hello"},"timestamp":"2026-05-01T00:00:01Z"}\n`;
  let home: string;
  let gstackHome: string;

  beforeEach(() => {
    home = realpathSync(makeTestHome());
    gstackHome = join(home, ".gstack");
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function claudeSession(configRoot: string, project: string, id: string): string {
    const dir = join(configRoot, "projects", project);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.jsonl`);
    writeFileSync(file, CLAUDE_SESSION, "utf-8");
    return file;
  }

  function codexSession(codexRoot: string, id: string): string {
    const stamp = new Date().toISOString();
    const dir = join(codexRoot, "sessions", ...stamp.slice(0, 10).split("-"));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `rollout-${id}.jsonl`);
    writeFileSync(file, [
      { type: "session_meta", timestamp: stamp, payload: { id, cwd: "/tmp/foo" } },
      { type: "response_item", timestamp: stamp, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return file;
  }

  function probe(env: Record<string, string>): string {
    const r = runScript(["--probe", "--include-unattributed"], { HOME: home, GSTACK_HOME: gstackHome, ...env });
    expect(r.exitCode).toBe(0);
    return r.stdout;
  }

  it("walks CLAUDE_CONFIG_DIR/projects when ~/.claude is missing", () => {
    const configDir = join(home, "isolated", "claude-config");
    claudeSession(configDir, "tmp-foo", "override-session");
    expect(existsSync(join(home, ".claude"))).toBe(false);
    expect(probe({ CLAUDE_CONFIG_DIR: configDir })).toContain("Total files in window: 1");
  });

  it("walks CODEX_HOME/sessions when ~/.codex is missing", () => {
    const codexHome = join(home, "isolated", "codex-home");
    codexSession(codexHome, "override");
    expect(existsSync(join(home, ".codex"))).toBe(false);
    expect(probe({ CODEX_HOME: codexHome })).toContain("Total files in window: 1");
  });

  it("an override replaces the home default instead of adding to it", () => {
    const configDir = join(home, "claude-config");
    const codexHome = join(home, "codex-home");
    claudeSession(configDir, "tmp-foo", "override-session");
    codexSession(codexHome, "override");
    claudeSession(join(home, ".claude"), "tmp-foo", "home-session");
    codexSession(join(home, ".codex"), "home");
    expect(probe({ CLAUDE_CONFIG_DIR: configDir, CODEX_HOME: codexHome })).toContain("Total files in window: 2");
  });

  it("empty or whitespace-only values fall back to ~/.claude and ~/.codex", () => {
    claudeSession(join(home, ".claude"), "tmp-foo", "home-session");
    codexSession(join(home, ".codex"), "home");
    expect(probe({ CLAUDE_CONFIG_DIR: "", CODEX_HOME: "" })).toContain("Total files in window: 2");
    expect(probe({ CLAUDE_CONFIG_DIR: "   ", CODEX_HOME: "\t \n" })).toContain("Total files in window: 2");
  });

  it("resolves the roots from the environment with trimming and home fallbacks", async () => {
    const { claudeConfigRoot, codexHomeRoot } = await import("../bin/gstack-memory-ingest");
    const { homedir } = await import("os");
    expect(claudeConfigRoot({ CLAUDE_CONFIG_DIR: " /srv/claude " })).toBe("/srv/claude");
    expect(codexHomeRoot({ CODEX_HOME: "/srv/codex" })).toBe("/srv/codex");
    for (const blank of [undefined, "", "  ", "\t\n"]) {
      expect(claudeConfigRoot({ CLAUDE_CONFIG_DIR: blank })).toBe(join(homedir(), ".claude"));
      expect(codexHomeRoot({ CODEX_HOME: blank })).toBe(join(homedir(), ".codex"));
    }
  });

  it("reaches an override through a symlinked root, as on macOS /var", () => {
    const real = join(home, "real-config");
    claudeSession(real, "tmp-foo", "linked-session");
    const link = join(home, "linked-config");
    symlinkSync(real, link);
    expect(probe({ CLAUDE_CONFIG_DIR: link })).toContain("Total files in window: 1");
  });
});
