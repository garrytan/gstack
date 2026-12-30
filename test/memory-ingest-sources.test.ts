/**
 * A4 (#2140): transcripts import into their originating repository's own
 * gbrain source, registered machine-local and non-federated before the first
 * import; transcripts with no repository never reach the default or a
 * federated source, and stay on the machine when the brain is remote.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { installFakeBrain } from "./helpers/fake-gbrain-brain";
import { transcriptCheckoutPath, transcriptSourceId } from "../bin/gstack-memory-ingest";

const SCRIPT = join(import.meta.dir, "..", "bin", "gstack-memory-ingest.ts");

describe("memory ingest: per-repository transcript sources (A4)", () => {
  let home = "";
  let gstackHome = "";
  let env: Record<string, string> = {};
  let brain: ReturnType<typeof installFakeBrain>;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "gstack-tx-sources-"));
    gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    brain = installFakeBrain(home);
    env = {
      HOME: home, GSTACK_HOME: gstackHome, PATH: `${brain.binDir}:/usr/bin:/bin`, TMPDIR: home,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    };
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function repo(name: string): string {
    const dir = join(home, "repos", name);
    mkdirSync(dir, { recursive: true });
    for (const args of [["init", "-q", dir], ["-C", dir, "remote", "add", "origin", `https://github.com/acme/${name}.git`]]) {
      expect(spawnSync("git", args, { env, timeout: 10_000 }).status).toBe(0);
    }
    return dir;
  }
  function session(id: string, cwd: string): string {
    const dir = join(home, ".claude", "projects", "p");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${id}.jsonl`);
    const ts = new Date().toISOString();
    writeFileSync(path,
      JSON.stringify({ type: "user", message: { role: "user", content: `hello from ${id}` }, timestamp: ts, cwd }) + "\n" +
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: "ok" }, timestamp: ts }) + "\n");
    return path;
  }
  function run(args: string[]) {
    const r = spawnSync(process.execPath, [SCRIPT, "--sources", "transcript", ...args], { env, cwd: home, encoding: "utf-8", timeout: 60_000 });
    return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
  }
  const sessions = () => JSON.parse(readFileSync(join(gstackHome, ".transcript-ingest-state.json"), "utf8")).sessions;
  const calls = (): string[][] => existsSync(brain.callLog) ? readFileSync(brain.callLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const fakeBrain = () => JSON.parse(readFileSync(brain.brainFile, "utf8"));

  describe("sessions with no repository on a remote brain marked personal", () => {
    const own = "gstack-transcripts-unattributed";
    const usePostgres = () => {
      mkdirSync(join(home, ".gbrain"), { recursive: true });
      writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify({ engine: "postgres", database_url: "postgresql://owner@db.example.invalid/brain" }));
      const mark = run(["--bulk", "--include-unattributed"]).stderr.match(/set (brain_trust_policy@[0-9a-f]+) personal/)![1]!;
      expect(spawnSync("bash", [join(SCRIPT, "..", "gstack-config"), "set", mark, "personal"], { env: { ...env, PATH: process.env.PATH! }, timeout: 30_000 }).status).toBe(0);
    };
    const seed = (federated: boolean, extra = {}) => writeFileSync(brain.brainFile, JSON.stringify({ sources: { default: { federated: true }, [own]: { federated, ...extra } }, pages: {} }));

    it("stay local while other searches include their own source", () => {
      session("private", home);
      usePostgres();
      seed(true);
      expect(run(["--bulk", "--include-unattributed"]).stderr).toContain(`gbrain sources unfederate ${own}`);
      expect(Object.keys(fakeBrain().pages[own] ?? {})).toEqual([]);
      seed(false);
      expect(run(["--bulk", "--include-unattributed"]).status).toBe(0);
      expect(Object.keys(fakeBrain().pages[own])).toHaveLength(1);
    }, 60_000);

    it("stay local whatever else is in the batch", () => {
      const paths = ["aaa", "mmm", "zzz"].map((name) => { mkdirSync(join(home, name)); return session(`${name}0000001`, join(home, name)); });
      expect(run(["--bulk", "--include-unattributed"]).status).toBe(0);
      for (const name of ["aaa", "zzz"]) for (const args of [["init", "-q", join(home, name)], ["-C", join(home, name), "remote", "add", "origin", `https://github.com/acme/${name}.git`]]) spawnSync("git", args, { env, timeout: 10_000 });
      for (const path of paths) writeFileSync(path, readFileSync(path, "utf8") + JSON.stringify({ type: "user", message: { role: "user", content: "more" }, timestamp: new Date().toISOString() }) + "\n");
      usePostgres();
      seed(true);
      expect(run(["--bulk", "--include-unattributed"]).stderr).toContain(`gbrain sources unfederate ${own}`);
      expect(Object.keys(fakeBrain().pages[own] ?? {})).toEqual([]);
    }, 60_000);

    it("stay local when a saved import resumes without naming them", () => {
      session("private", home);
      usePostgres();
      seed(false);
      env.FAKE_COPY_STAGE = join(gstackHome, `.staging-ingest-saved-src-${own}`);
      expect(run(["--bulk", "--include-unattributed"]).status).toBe(0);
      const saved = join(home, "saved");
      cpSync(env.FAKE_COPY_STAGE, saved, { recursive: true });
      env.GSTACK_INGEST_RESUME_DIR = env.FAKE_COPY_STAGE;
      delete env.FAKE_COPY_STAGE;
      session("tool000000001", repo("tool"));
      const resume = () => {
        cpSync(saved, env.GSTACK_INGEST_RESUME_DIR!, { recursive: true });
        return run(["--bulk"]).stderr;
      };
      seed(true);
      expect(resume()).toContain(`gbrain sources unfederate ${own}`);
      expect(Object.keys(fakeBrain().pages[own] ?? {})).toEqual([]);
      seed(false);
      resume();
      expect(Object.keys(fakeBrain().pages[own])).toHaveLength(1);
    }, 60_000);

    it("stay local when gbrain cannot list its sources, even with a usable checkout", () => {
      env.FAKE_MANAGED = "1";
      session("private", home);
      expect(run(["--bulk", "--include-unattributed"]).status).toBe(0);
      session("private2", home);
      usePostgres();
      const before = fakeBrain();
      before.sources[own].federated = true;
      writeFileSync(brain.brainFile, JSON.stringify(before));
      env.FAKE_LIST_FAILS = "1";
      expect(run(["--bulk", "--include-unattributed"]).stderr).toContain(`gbrain did not list source ${own}`);
      expect(Object.keys(fakeBrain().pages[own])).toHaveLength(1);
      delete env.FAKE_LIST_FAILS;
      for (const answer of ["{}", '{"sources":[]}']) {
        env.FAKE_LIST = answer;
        expect(run(["--bulk", "--include-unattributed"]).stderr).toContain(`gbrain did not list source ${own}`);
      }
      expect(Object.keys(fakeBrain().pages[own])).toHaveLength(1);
    }, 60_000);

    it("stay local when their source turns out to be shared once it is bound", () => {
      env.FAKE_MANAGED = "1";
      session("private", home);
      usePostgres();
      seed(true);
      env.FAKE_LIST = '{"sources":[]}';
      expect(run(["--bulk", "--include-unattributed"]).stderr).toContain(`gbrain did not list source ${own}`);
      delete env.FAKE_LIST;
      for (const nth of ["1", "2", "3"]) {
        seed(false);
        rmSync(brain.callLog, { force: true });
        env.FAKE_SHARED_FROM = nth;
        expect(run(["--bulk", "--include-unattributed"]).stderr, `shared before list ${nth}`).toContain(`gbrain sources unfederate ${own}`);
        expect(Object.keys(fakeBrain().pages[own] ?? {})).toEqual([]);
      }
      delete env.FAKE_SHARED_FROM;
      seed(false);
      expect(run(["--bulk", "--include-unattributed"]).status).toBe(0);
      expect(Object.keys(fakeBrain().pages[own])).toHaveLength(1);
    }, 60_000);
  });

  it("a bulk run across three repositories registers three non-federated sources and imports each one sequentially", () => {
    const paths = ["alpha", "beta", "gamma"].map((n) => session(`${n}00000000001`, repo(n)));
    const r = run(["--bulk", "--quiet"]);
    expect(r.status).toBe(0);
    const ids = ["alpha", "beta", "gamma"].map((n) => transcriptSourceId(`github.com/acme/${n}`));
    expect(new Set(ids).size).toBe(3);
    const log = calls();
    for (const id of ids) {
      const add = log.findIndex((c) => c[0] === "sources" && c[1] === "add" && c[2] === id);
      const imp = log.findIndex((c) => c[0] === "import" && c.includes("--source-id") && c[c.indexOf("--source-id") + 1] === id);
      expect(add).toBeGreaterThan(-1);
      expect(log[add]).toContain("--no-federated");
      expect(imp).toBeGreaterThan(add);
      expect(fakeBrain().sources[id].federated).toBe(false);
    }
    expect(log.filter((c) => c[0] === "import")).toHaveLength(3);
    expect(log.some((c) => c[0] === "import" && !c.includes("--source-id"))).toBe(false);
    const s = sessions();
    paths.forEach((p, i) => expect(s[p]).toMatchObject({ status: "ingested", source_id: ids[i] }));
    expect(Object.keys(fakeBrain().pages.default ?? {})).toEqual([]);
    // Registration is cached: a second run with new pages adds no source.
    session("alpha00000000002", join(home, "repos", "alpha"));
    rmSync(brain.callLog);
    expect(run(["--incremental", "--quiet"]).status).toBe(0);
    expect(calls().some((c) => c[0] === "sources" && c[1] === "add")).toBe(false);
  });

  it("--include-unattributed sends repo-less transcripts only to the machine-local unattributed source", () => {
    const loose = session("loose0000001", join(home, "not-a-repo"));
    expect(run(["--bulk", "--quiet"]).status).toBe(0);
    expect(calls().some((c) => c[0] === "import")).toBe(false);
    expect(run(["--bulk", "--quiet", "--include-unattributed"]).status).toBe(0);
    expect(sessions()[loose]).toMatchObject({ status: "ingested", source_id: "gstack-transcripts-unattributed" });
    expect(fakeBrain().sources["gstack-transcripts-unattributed"].federated).toBe(false);
    expect(Object.keys(fakeBrain().pages.default ?? {})).toEqual([]);
  });

  it("refuses unattributed transcripts for a remote (Postgres) brain while attributed ones import", () => {
    mkdirSync(join(home, ".gbrain"), { recursive: true });
    writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify({ engine: "postgres", database_url: ["postgresql://u", "p@db.example.com/brain"].join(":") }));
    const loose = session("loose0000001", join(home, "not-a-repo"));
    const kept = session("alpha0000001", repo("alpha"));
    const r = run(["--bulk", "--quiet", "--include-unattributed"]);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("kept 1 unattributed transcript(s) on this machine: the brain is remote");
    expect(sessions()[loose]).toBeUndefined();
    expect(sessions()[kept].status).toBe("ingested");
    expect(fakeBrain().sources["gstack-transcripts-unattributed"]).toBeUndefined();
  });

  it("a transcript stamped before this release keeps its default source when it changes, so no duplicate appears", () => {
    const path = session("legacy000001", repo("alpha"));
    writeFileSync(join(gstackHome, ".transcript-ingest-state.json"), JSON.stringify({
      schema_version: 1, last_writer: "gstack-memory-ingest",
      sessions: { [path]: { mtime_ns: 1, sha256: "old", ingested_at: "2026-09-01T00:00:00Z", page_slug: "transcripts/claude-code/acme-alpha/old" } },
    }));
    expect(run(["--incremental", "--quiet"]).status).toBe(0);
    const imports = calls().filter((c) => c[0] === "import");
    expect(imports).toHaveLength(1);
    expect(imports[0].slice(imports[0].indexOf("--source-id"), imports[0].indexOf("--source-id") + 2)).toEqual(["--source-id", "default"]);
    expect(sessions()[path]).toMatchObject({ status: "ingested", source_id: "default" });
    expect(calls().some((c) => c[0] === "sources" && c[1] === "add")).toBe(false);
  });

  it("when gbrain cannot register sources the partition stays local, unstamped, and the run says why", () => {
    const path = session("alpha0000001", repo("alpha"));
    const r = spawnSync(process.execPath, [SCRIPT, "--sources", "transcript", "--bulk", "--quiet"], {
      env: { ...env, FAKE_NO_SOURCES: "1" }, cwd: home, encoding: "utf-8", timeout: 60_000,
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/kept 1 transcript page\(s\) for github\.com\/acme\/alpha on this machine: could not register gbrain source gstack-transcripts-\S+/);
    expect(calls().some((c) => c[0] === "import")).toBe(false);
    expect(sessions()[path]).toBeUndefined();
  });

  describe("curated notes name the source they go to", () => {
    const app = "gstack-code-app-1234abcd";
    const plan = () => {
      const file = join(gstackHome, "projects", "acme-app", "ceo-plans", "2026-12-01-pricing.md");
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "---\nstatus: ACTIVE\n---\n# CEO Plan: pricing\n\nWe charge more in March.\n");
      return file;
    };
    const seed = (extra: object = {}) => writeFileSync(brain.brainFile, JSON.stringify({ sources: { default: { federated: true }, [app]: { federated: true, local_path: join(home, "app"), strategy: "code" }, ...extra }, pages: {} }));
    const ingest = (extra: Record<string, string> = {}) => {
      const r = spawnSync(process.execPath, [SCRIPT, "--sources", "ceo-plan", "--incremental", "--quiet"], { env: { ...env, ...extra }, cwd: home, encoding: "utf-8", timeout: 60_000 });
      return { status: r.status, stderr: r.stderr || "" };
    };
    const pages = (id: string) => Object.keys(fakeBrain().pages[id] ?? {});

    it("the default one beside a code project, or the one GBRAIN_SOURCE names", () => {
      const file = plan();
      seed({ vault: { federated: true } });
      expect(ingest().status).toBe(0);
      expect(pages("default")).toHaveLength(1);
      expect(sessions()[file]).toMatchObject({ status: "ingested", source_id: "default" });
      rmSync(join(gstackHome, ".transcript-ingest-state.json"));
      expect(ingest({ GBRAIN_SOURCE: "vault" }).status).toBe(0);
      expect(pages("vault")).toHaveLength(1);
      expect(calls().filter((c) => c[0] === "import").every((c) => c.includes("--source-id"))).toBe(true);
      expect(pages(app)).toEqual([]);
    });

    it("send nothing and fail when that is a code project, or gbrain can't say", () => {
      const file = plan();
      seed();
      let r = ingest({ GBRAIN_SOURCE: app });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("1 note(s) were not sent");
      r = ingest({ FAKE_LIST_FAILS: "1" });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("gbrain did not say which folders its sources use");
      expect(calls().some((c) => c[0] === "import")).toBe(false);
      expect(sessions()[file]).toBeUndefined();
    });

    it("a note recorded in a code project is sent once more, unchanged, to where notes go", () => {
      const file = plan();
      seed();
      expect(ingest().status).toBe(0);
      const statePath = join(gstackHome, ".transcript-ingest-state.json");
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      state.sessions[file].source_id = app;
      writeFileSync(statePath, JSON.stringify(state));
      seed();
      expect(ingest().status).toBe(0);
      expect(pages("default")).toHaveLength(1);
      expect(sessions()[file]).toMatchObject({ status: "ingested", source_id: "default" });
      rmSync(brain.callLog);
      expect(ingest().status).toBe(0);
      expect(calls().some((c) => c[0] === "import")).toBe(false);
    });
  });

  describe("managed gbrain 0.60: each transcript source is bound to its own checkout (#3097)", () => {
    const managed = (extra: Record<string, string> = {}) => ({ FAKE_MANAGED: "1", ...extra });
    function runWith(args: string[], extra: Record<string, string>) {
      const r = spawnSync(process.execPath, [SCRIPT, "--sources", "transcript", ...args], { env: { ...env, ...extra }, cwd: home, encoding: "utf-8", timeout: 60_000 });
      return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
    }
    const git = (dir: string, ...args: string[]) => spawnSync("git", ["-C", dir, ...args], { env, encoding: "utf-8", timeout: 10_000 });
    const pageFiles = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".md")).map((e) => e.name).sort();
    const alpha = transcriptSourceId("github.com/acme/alpha");
    const checkout = () => transcriptCheckoutPath(alpha, join(gstackHome, "gbrain-transcript-sources"));
    const seedBrain = (sources: Record<string, unknown>, pages: Record<string, unknown> = {}) =>
      writeFileSync(brain.brainFile, JSON.stringify({ sources: { default: { federated: true }, ...sources }, pages }));

    it("a fresh source is bound to a checkout under the state root, imports, and keeps one snapshot commit across runs", () => {
      const first = session("alpha00000000001", repo("alpha"));
      const r = runWith(["--bulk", "--quiet"], managed());
      expect(r.status).toBe(0);
      const add = calls().find((c) => c[0] === "sources" && c[1] === "add" && c[2] === alpha)!;
      expect(add).toEqual(expect.arrayContaining(["--path", checkout(), "--no-federated"]));
      expect(fakeBrain().sources[alpha].binding).toMatchObject({ owner_host_id: "host-local", local_path: checkout(), state: "active" });
      expect(sessions()[first]).toMatchObject({ status: "ingested", source_id: alpha });
      expect(pageFiles(checkout())).toHaveLength(1);
      expect(git(checkout(), "rev-list", "--count", "HEAD").stdout.trim()).toBe("1");
      expect(git(checkout(), "status", "--porcelain").stdout.trim()).toBe("");

      // Second run: a new session lands, the source is not added again, and
      // the checkout still holds exactly one commit with both pages.
      session("alpha00000000002", join(home, "repos", "alpha"));
      rmSync(brain.callLog);
      expect(runWith(["--incremental", "--quiet"], managed()).status).toBe(0);
      expect(calls().some((c) => c[0] === "sources" && c[1] === "add")).toBe(false);
      expect(pageFiles(checkout())).toHaveLength(2);
      expect(git(checkout(), "rev-list", "--count", "HEAD").stdout.trim()).toBe("1");
      expect(git(checkout(), "ls-files").stdout.trim().split("\n").filter((f) => f.endsWith(".md"))).toHaveLength(2);
      expect(git(checkout(), "reflog").stdout.trim()).toBe("");
    });

    it("an existing path-less source registered by an earlier run is migrated on the next run and its imports land", () => {
      const path = session("alpha00000000001", repo("alpha"));
      seedBrain({ [alpha]: { federated: false } });
      writeFileSync(join(gstackHome, ".transcript-ingest-state.json"), JSON.stringify({
        schema_version: 2, last_writer: "gstack-memory-ingest", sessions: {},
        sources: { [alpha]: { repo: "github.com/acme/alpha", registered_at: "2026-10-01T00:00:00Z" } },
      }));
      const r = runWith(["--bulk", "--quiet"], managed());
      expect(r.status).toBe(0);
      expect(r.stderr).toContain(`bound gbrain source ${alpha} to ${checkout()}: it had no checkout`);
      expect(fakeBrain().sources[alpha]).toMatchObject({ local_path: checkout(), binding: { owner_host_id: "host-local" } });
      expect(sessions()[path]).toMatchObject({ status: "ingested", source_id: alpha });
      expect(git(checkout(), "rev-list", "--count", "HEAD").stdout.trim()).toBe("1");
    });

    it("a migrated source whose pages predate the binding stays uncommitted until they re-import, then snapshots", () => {
      const path = session("alpha00000000001", repo("alpha"));
      // Imported before managed persistence: the page is in the brain, with no file.
      expect(runWith(["--bulk", "--quiet"], {}).status).toBe(0);
      expect(sessions()[path]).toMatchObject({ status: "ingested", source_id: alpha });
      session("alpha00000000002", join(home, "repos", "alpha"));
      const r = runWith(["--incremental", "--quiet"], managed());
      expect(r.status).toBe(0);
      expect(r.stderr).toContain("1 page(s) imported before the binding are re-imported on the next run");
      expect(r.stderr).toContain(`left the checkout of ${alpha} uncommitted: gbrain holds 2 page(s) for it and 1 have a file`);
      expect(git(checkout(), "rev-parse", "--verify", "-q", "HEAD").status).not.toBe(0);
      expect(sessions()[path].status).toBe("refused");
      expect(runWith(["--incremental", "--quiet"], managed()).status).toBe(0);
      expect(sessions()[path]).toMatchObject({ status: "ingested", source_id: alpha });
      expect(pageFiles(checkout())).toHaveLength(2);
      expect(git(checkout(), "rev-list", "--count", "HEAD").stdout.trim()).toBe("1");
    });

    it("a resumed timeout checkpoint staged before the upgrade is admitted and migrated before it imports", () => {
      const path = session("alpha00000000001", repo("alpha"));
      const stage = join(gstackHome, `.staging-ingest-1-2-src-${alpha}`);
      // Before the upgrade: a path-less source, and a stage left behind by an import that never landed.
      runWith(["--bulk", "--quiet"], { FAKE_FAIL: "transcripts", FAKE_COPY_STAGE: stage });
      expect(fakeBrain().sources[alpha].local_path).toBeUndefined();
      expect(sessions()[path]).toBeUndefined();
      expect(existsSync(stage)).toBe(true);
      rmSync(brain.callLog);
      const r = runWith(["--bulk", "--quiet"], managed({ GSTACK_INGEST_RESUME_DIR: stage }));
      expect(r.status).toBe(0);
      const log = calls();
      const add = log.findIndex((c) => c[0] === "sources" && c[1] === "add" && c.includes("--path"));
      const imp = log.findIndex((c) => c[0] === "import" && c[1] === stage);
      expect(add).toBeGreaterThan(-1);
      expect(imp).toBeGreaterThan(add);
      expect(sessions()[path]).toMatchObject({ status: "ingested", source_id: alpha });
      expect(existsSync(stage)).toBe(false);
    });

    it("a source held by another owner is left alone, with a message naming the owner and the commands", () => {
      const path = session("alpha00000000001", repo("alpha"));
      seedBrain({ [alpha]: { federated: false, binding: { owner_host_id: "host-other", local_path: "/srv/other/alpha", state: "active" } } });
      const r = runWith(["--bulk", "--quiet"], managed());
      expect(r.status).toBe(0);
      expect(r.stderr).toContain(`gbrain source ${alpha} is held by another owner (host host-other, checkout (none on this host))`);
      expect(r.stderr).toContain(`gbrain sources writer status --source ${alpha} --json`);
      expect(r.stderr).toContain(`gbrain sources set-path ${alpha} ${checkout()}`);
      expect(r.stderr).toContain("docs/troubleshooting.md#memory-ingest-transcript-checkout");
      expect(calls().some((c) => c[0] === "sources" && c[1] === "add")).toBe(false);
      expect(calls().some((c) => c[0] === "import")).toBe(false);
      expect(fakeBrain().sources[alpha].binding.owner_host_id).toBe("host-other");
      expect(sessions()[path]).toBeUndefined();
      expect(existsSync(checkout())).toBe(false);
    });

    it("a source this host bound to a different directory is not taken over either", () => {
      session("alpha00000000001", repo("alpha"));
      const elsewhere = join(home, "elsewhere");
      mkdirSync(elsewhere);
      seedBrain({ [alpha]: { federated: false, local_path: elsewhere, binding: { owner_host_id: "host-local", local_path: elsewhere, state: "active" } } });
      const r = runWith(["--bulk", "--quiet"], managed());
      expect(r.stderr).toContain(`is held by another owner (this host, checkout ${elsewhere})`);
      expect(calls().some((c) => c[0] === "import")).toBe(false);
      expect(fakeBrain().sources[alpha].binding.local_path).toBe(elsewhere);
    });

    it("binding is refused under an ephemeral state root; an already-bound source still imports there", () => {
      const path = session("alpha00000000001", repo("alpha"));
      const r = runWith(["--bulk", "--quiet"], managed({ GSTACK_EPHEMERAL: "1" }));
      expect(r.status).toBe(0);
      expect(r.stderr).toContain("this state root");
      expect(r.stderr).toContain("is ephemeral (GSTACK_EPHEMERAL=1), so gstack does not bind one");
      expect(r.stderr).toContain("GSTACK_STATE_ROOT=<durable directory> gstack-memory-ingest --bulk");
      expect(calls().some((c) => c[0] === "sources" && c[1] === "add")).toBe(false);
      expect(sessions()[path]).toBeUndefined();
      // Bound on a durable run, then ingesting again on an ephemeral one.
      expect(runWith(["--bulk", "--quiet"], managed()).status).toBe(0);
      session("alpha00000000002", join(home, "repos", "alpha"));
      expect(runWith(["--incremental", "--quiet"], managed({ GSTACK_EPHEMERAL: "1" })).status).toBe(0);
      expect(pageFiles(checkout())).toHaveLength(2);
    });
  });
});
