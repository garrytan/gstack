/**
 * Unit tests for lib/gbrain-sources.ts (per /plan-eng-review D3 DRY extraction).
 *
 * The helper shells out to the real `gbrain` CLI. To test idempotency
 * deterministically without a live brain, we put a fake `gbrain` binary on
 * PATH that emits canned `sources list --json` output and records its
 * invocations. The same trick `test/gstack-gbrain-source-wireup.test.ts` uses.
 */

import { describe, it, expect } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync, chmodSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { usePrivateStateRoot } from "./helpers/private-state-root";

usePrivateStateRoot();

import {
  coversPath,
  ensureCodeSourceStrategy,
  ensureSourceRegistered,
  findCoveringSource,
  isArchivedSource,
  isCanonicalOverlapError,
  isOverlappingPathError,
  parseOverlappingSourceIds,
  probeSource,
  readSourceStrategy,
  sourcePageCount,
} from "../lib/gbrain-sources";

interface FakeGbrainSetup {
  bindir: string;
  statePath: string;
  logPath: string;
  /**
   * Env to pass to helper calls. Bun's execFileSync does NOT respect runtime
   * mutations of process.env.PATH; we have to pass env explicitly. Production
   * callers leave this unset (inherit process.env) — the helper signature has
   * an optional `env` param specifically for tests.
   */
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
}

/**
 * Build a temp dir with a fake `gbrain` shell script on PATH. The fake honors:
 *   gbrain sources list --json     → cat $STATE_PATH
 *   gbrain sources add <id> --path <p> [--federated]  → append to state, log
 *   gbrain sources remove <id> --confirm-destructive  → drop from state, log
 *                                                       (#1985: remove WITHOUT
 *                                                       --confirm-destructive
 *                                                       fails like gbrain >= 0.42)
 *   gbrain --version                                  → echo "gbrain 0.42.40.0"
 * Anything else exits 1.
 */
function makeFakeGbrain(initialState: { sources: Array<{ id: string; local_path: string; federated?: boolean; page_count?: number }> }): FakeGbrainSetup {
  const tmp = mkdtempSync(join(tmpdir(), "gbrain-sources-test-"));
  const bindir = join(tmp, "bin");
  mkdirSync(bindir, { recursive: true });
  const statePath = join(tmp, "state.json");
  const logPath = join(tmp, "calls.log");
  writeFileSync(statePath, JSON.stringify(initialState));
  writeFileSync(logPath, "");

  const fake = `#!/bin/sh
echo "$@" >> "${logPath}"
case "$1 $2" in
  "--version ")
    echo "gbrain 0.42.40.0"
    exit 0
    ;;
  "sources list")
    cat "${statePath}"
    exit 0
    ;;
  "sources add")
    ID="$3"
    shift 3
    PATH_VAL=""
    FED="false"
    while [ $# -gt 0 ]; do
      case "$1" in
        --path) PATH_VAL="$2"; shift 2 ;;
        --federated) FED="true"; shift ;;
        *) shift ;;
      esac
    done
    NEW=$(jq --arg id "$ID" --arg path "$PATH_VAL" --argjson fed "$FED" \
      '.sources += [{id: $id, local_path: $path, federated: $fed, page_count: 0}]' "${statePath}")
    echo "$NEW" > "${statePath}"
    exit 0
    ;;
  "sources remove")
    ID="$3"
    # #1985: gbrain >= 0.42 gates remove behind --confirm-destructive; --yes
    # alone no longer suppresses the data-loss prompt. Refuse without it so the
    # drift re-register path is exercised against real gbrain 0.42 behavior.
    case " $* " in
      *" --confirm-destructive "*) : ;;
      *)
        echo "This will permanently delete pages. To proceed, pass --confirm-destructive" >&2
        exit 1
        ;;
    esac
    NEW=$(jq --arg id "$ID" '.sources = (.sources | map(select(.id != $id)))' "${statePath}")
    echo "$NEW" > "${statePath}"
    exit 0
    ;;
esac
echo "fake gbrain: unknown command: $@" >&2
exit 1
`;
  const fakePath = join(bindir, "gbrain");
  writeFileSync(fakePath, fake);
  chmodSync(fakePath, 0o755);

  // Build the env override we'll pass to helper calls. We do NOT mutate
  // process.env globally because Bun's execFileSync caches PATH at process
  // start; explicit env is the only reliable way to redirect spawn-time PATH.
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bindir}:${process.env.PATH || ""}` };

  return {
    bindir,
    statePath,
    logPath,
    env,
    cleanup: () => {
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

describe("probeSource", () => {
  it("returns absent when source id is not in the list", () => {
    const fake = makeFakeGbrain({ sources: [{ id: "other-source", local_path: "/x" }] });
    const state = probeSource("gstack-code-foo", fake.env);
    expect(state.status).toBe("absent");
    expect(state.registered_path).toBeUndefined();
    fake.cleanup();
  });

  it("returns match when source id is registered (path included)", () => {
    const fake = makeFakeGbrain({
      sources: [{ id: "gstack-code-foo", local_path: "/Users/me/repo" }],
    });
    const state = probeSource("gstack-code-foo", fake.env);
    expect(state.status).toBe("match");
    expect(state.registered_path).toBe("/Users/me/repo");
    fake.cleanup();
  });
});

describe("ensureSourceRegistered", () => {
  it("adds source when absent, returns changed=true", async () => {
    const fake = makeFakeGbrain({ sources: [] });
    const result = await ensureSourceRegistered("gstack-code-foo", "/Users/me/repo", {
      federated: true,
      env: fake.env,
    });
    expect(result.changed).toBe(true);
    expect(result.state.status).toBe("match");
    expect(result.state.registered_path).toBe("/Users/me/repo");

    const log = readFileSync(fake.logPath, "utf-8");
    expect(log).toContain("sources add gstack-code-foo --path /Users/me/repo --federated");
    expect(log).not.toContain("sources remove");
    fake.cleanup();
  });

  it("is a no-op when source is already at the correct path, returns changed=false", async () => {
    const fake = makeFakeGbrain({
      sources: [{ id: "gstack-code-foo", local_path: "/Users/me/repo" }],
    });
    const result = await ensureSourceRegistered("gstack-code-foo", "/Users/me/repo", { env: fake.env });
    expect(result.changed).toBe(false);
    expect(result.state.status).toBe("match");

    const log = readFileSync(fake.logPath, "utf-8");
    expect(log).toContain("sources list --json");
    expect(log).not.toContain("sources add");
    expect(log).not.toContain("sources remove");
    fake.cleanup();
  });

  // Drift-path tests pin the #1734 guard inputs (inactive autopilot, allowed
  // remove) so a REAL autopilot running on the dev machine can't flip them.
  const guardsPinnedInactive = {
    autopilotProbe: { lockPaths: [], processRunning: () => false },
    removeDecision: { keepStorage: false },
  } as const;

  it("recreates source when path differs (gbrain has no `sources update`), returns changed=true", async () => {
    const fake = makeFakeGbrain({
      sources: [{ id: "gstack-code-foo", local_path: "/old/path" }],
    });
    const result = await ensureSourceRegistered("gstack-code-foo", "/new/path", {
      federated: true,
      env: fake.env,
      ...guardsPinnedInactive,
    });
    expect(result.changed).toBe(true);
    expect(result.state.status).toBe("match");
    expect(result.state.registered_path).toBe("/new/path");

    const log = readFileSync(fake.logPath, "utf-8");
    // #1985: the remove must carry --confirm-destructive (gbrain >= 0.42 gate).
    expect(log).toContain("sources remove gstack-code-foo --yes --confirm-destructive");
    expect(log).toContain("sources add gstack-code-foo --path /new/path --federated");
    fake.cleanup();
  });

  // #1985: regression. gbrain >= 0.42 refuses `sources remove` without
  // --confirm-destructive. On the drift path that surfaces as "source
  // registration failed" and aborts the /sync-gbrain code stage for every
  // already-registered source whose path drifted. Before the fix the remove
  // was issued with `--yes` only, so the guard-simulating fake rejects it and
  // ensureSourceRegistered throws. The fix passes --confirm-destructive, so
  // the re-register succeeds.
  it("re-registers across the gbrain >= 0.42 destructive-remove guard (does not throw)", async () => {
    const fake = makeFakeGbrain({
      sources: [{ id: "gstack-code-foo", local_path: "/old/path" }],
    });
    const result = await ensureSourceRegistered("gstack-code-foo", "/new/path", {
      federated: true,
      env: fake.env,
      ...guardsPinnedInactive,
    });
    expect(result.changed).toBe(true);
    expect(result.state.status).toBe("match");
    expect(result.state.registered_path).toBe("/new/path");

    // The old source was actually removed (the guarded remove succeeded), then
    // the new path was added — not left behind as a stale duplicate.
    const finalState = JSON.parse(readFileSync(fake.statePath, "utf-8"));
    expect(finalState.sources).toHaveLength(1);
    expect(finalState.sources[0].local_path).toBe("/new/path");
    fake.cleanup();
  });

  // #1734 tripwire: the drift remove deletes pages/chunks/embeddings, so it
  // must refuse while a gbrain autopilot is active — and refuse LOUDLY (throw),
  // not silently return changed=false. Before the guard routing, this path
  // issued the remove unconditionally.
  it("REFUSES the drift remove while autopilot is active (throws, no remove issued)", async () => {
    const fake = makeFakeGbrain({
      sources: [{ id: "gstack-code-foo", local_path: "/old/path" }],
    });
    await expect(
      ensureSourceRegistered("gstack-code-foo", "/new/path", {
        env: fake.env,
        autopilotProbe: { lockPaths: [], processRunning: () => true },
        removeDecision: { keepStorage: false },
      }),
    ).rejects.toThrow(/autopilot active/);

    const log = readFileSync(fake.logPath, "utf-8");
    expect(log).not.toContain("sources remove");
    expect(log).not.toContain("sources add");
    fake.cleanup();
  });

  it("REFUSES the drift remove when decideSourceRemove disallows (fail closed, throws)", async () => {
    const fake = makeFakeGbrain({
      sources: [{ id: "gstack-code-foo", local_path: "/old/path" }],
    });
    await expect(
      ensureSourceRegistered("gstack-code-foo", "/new/path", {
        env: fake.env,
        autopilotProbe: { lockPaths: [], processRunning: () => false },
        // A sources-list read failure makes decideSourceRemove fail closed.
        removeDecision: {
          keepStorage: false,
          fetchRows: () => {
            throw new Error("sources list unavailable");
          },
        },
      }),
    ).rejects.toThrow(/fail closed/);

    const log = readFileSync(fake.logPath, "utf-8");
    expect(log).not.toContain("sources remove");
    fake.cleanup();
  });

  it("propagates decideSourceRemove extraArgs (--keep-storage) to the drift remove", async () => {
    const fake = makeFakeGbrain({
      sources: [{ id: "gstack-code-foo", local_path: "/old/path" }],
    });
    const result = await ensureSourceRegistered("gstack-code-foo", "/new/path", {
      env: fake.env,
      autopilotProbe: { lockPaths: [], processRunning: () => false },
      removeDecision: { keepStorage: true },
    });
    expect(result.changed).toBe(true);

    const log = readFileSync(fake.logPath, "utf-8");
    expect(log).toContain(
      "sources remove gstack-code-foo --yes --confirm-destructive --keep-storage",
    );
    fake.cleanup();
  });

  // Realpath normalization: a registered path that is a symlink alias of the
  // requested path is a MATCH, not drift. Declaring it drift triggers a
  // destructive remove + full re-index for a no-op (#1985 reporter hit the
  // remove on an unmoved repo; macOS /tmp -> /private/tmp is the usual cause).
  it("does NOT declare drift when registered path is a symlink alias of the requested path", async () => {
    const base = mkdtempSync(join(tmpdir(), "gbrain-sources-realpath-"));
    const realDir = join(base, "real-repo");
    const linkDir = join(base, "link-repo");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir);

    const fake = makeFakeGbrain({
      sources: [{ id: "gstack-code-foo", local_path: realDir }],
    });
    const result = await ensureSourceRegistered("gstack-code-foo", linkDir, {
      env: fake.env,
      ...guardsPinnedInactive,
    });
    expect(result.changed).toBe(false);
    expect(result.state.status).toBe("match");

    const log = readFileSync(fake.logPath, "utf-8");
    expect(log).not.toContain("sources remove");
    expect(log).not.toContain("sources add");
    fake.cleanup();
    rmSync(base, { recursive: true, force: true });
  });

  it("when reregister_on_drift=false and source is at different path, returns changed=false", async () => {
    const fake = makeFakeGbrain({
      sources: [{ id: "gstack-code-foo", local_path: "/old/path" }],
    });
    const result = await ensureSourceRegistered("gstack-code-foo", "/new/path", {
      reregister_on_drift: false,
      env: fake.env,
    });
    expect(result.changed).toBe(false);
    expect(result.state.status).toBe("drift");
    expect(result.state.registered_path).toBe("/old/path");

    const log = readFileSync(fake.logPath, "utf-8");
    expect(log).not.toContain("sources remove");
    expect(log).not.toContain("sources add");
    fake.cleanup();
  });
});

describe("sourcePageCount", () => {
  it("returns the page_count when the source is registered", () => {
    const fake = makeFakeGbrain({
      sources: [
        { id: "gstack-code-foo", local_path: "/x", page_count: 1247 },
        { id: "other-source", local_path: "/y", page_count: 99 },
      ],
    });
    expect(sourcePageCount("gstack-code-foo", fake.env)).toBe(1247);
    expect(sourcePageCount("other-source", fake.env)).toBe(99);
    fake.cleanup();
  });

  it("returns null when the source is absent", () => {
    const fake = makeFakeGbrain({ sources: [{ id: "other", local_path: "/x", page_count: 5 }] });
    expect(sourcePageCount("missing", fake.env)).toBeNull();
    fake.cleanup();
  });

  it("returns null when page_count is missing from the source object", () => {
    const fake = makeFakeGbrain({ sources: [{ id: "no-count", local_path: "/x" } as { id: string; local_path: string }] });
    expect(sourcePageCount("no-count", fake.env)).toBeNull();
    fake.cleanup();
  });
});

interface OverlapFakeSource {
  id: string;
  local_path?: string | null;
  federated?: boolean;
  page_count?: number;
  strategy?: string | null;
  archived?: boolean;
  archived_at?: string | null;
  status?: string | null;
  config?: { remote_url?: string | null; strategy?: string | null } | null;
}

interface OverlapFakeOpts {
  sources: OverlapFakeSource[];
  /** Emit gbrain v0.60.809.0 Guard 1 prior-import Error [overlapping_path] on sources add without --force. */
  guard1Error?: string;
  /** Emit gbrain v0.60.809.0 Guard 2 canonical directory Error [overlapping_path] even with --force. */
  guard2Error?: string;
  overlapExitCode?: number;
  /** Optional advisory stderr emitted on successful `sources add --force` (exit 0). */
  forceAddStderrNotice?: string;
  /** Controls `sources set-strategy` behavior. Default "ok" (real gbrain v0.60.809.0). */
  setStrategyMode?: "ok" | "unsupported" | "db-error" | "subcommand-usage";
  /** Simulate rollback `sources remove` failing (exit 1). */
  removeFail?: boolean;
  /** Simulate another sync populating page_count on the forced row during a failing set-strategy. */
  populateOnSetStrategyFail?: number;
  /** Simulate a concurrent writer populating pages right before `sources remove` executes (TOCTOU race). */
  populateOnRemove?: number;
  /** Simulate a concurrent covering source appearing on the second `sources list` call. */
  sourcesAfterFirstList?: OverlapFakeSource[];
}

function makeOverlapFakeGbrain(opts: OverlapFakeOpts): FakeGbrainSetup {
  const tmp = mkdtempSync(join(tmpdir(), "gbrain-sources-overlap-"));
  const bindir = join(tmp, "bin");
  mkdirSync(bindir, { recursive: true });
  const statePath = join(tmp, "state.json");
  const logPath = join(tmp, "calls.log");
  const listCountPath = join(tmp, "list-count.txt");
  writeFileSync(statePath, JSON.stringify({ sources: opts.sources }));
  writeFileSync(logPath, "");
  writeFileSync(listCountPath, "0");
  const guard1File = join(tmp, "guard1.err");
  writeFileSync(guard1File, opts.guard1Error ?? "");
  const guard2File = join(tmp, "guard2.err");
  writeFileSync(guard2File, opts.guard2Error ?? "");
  const exitCode = opts.overlapExitCode ?? 16;
  const setStrategyMode = opts.setStrategyMode ?? "ok";
  const forceAddNotice = opts.forceAddStderrNotice ?? "";
  const removeFail = opts.removeFail === true;
  const populateOnSetStrategyFail = opts.populateOnSetStrategyFail ?? 0;
  const populateOnRemove = opts.populateOnRemove ?? 0;
  const sourcesAfterFirstList = opts.sourcesAfterFirstList ?? null;

  const fake = `#!${process.execPath}
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, args.join(" ") + "\\n");
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
if (args[0] === "--version") {
  console.log("gbrain 0.60.809.0");
  process.exit(0);
}
if (args[0] === "sources" && args[1] === "list") {
  const countPath = ${JSON.stringify(listCountPath)};
  const n = Number(fs.readFileSync(countPath, "utf8")) + 1;
  fs.writeFileSync(countPath, String(n));
  const afterSources = ${JSON.stringify(sourcesAfterFirstList)};
  if (n >= 2 && afterSources) {
    state.sources = afterSources;
    fs.writeFileSync(statePath, JSON.stringify(state));
  }
  console.log(JSON.stringify(state));
  process.exit(0);
}
if (args[0] === "sources" && args[1] === "add") {
  if (args.includes("--strategy")) {
    process.stderr.write("error: unknown option '--strategy'\\n");
    process.exit(2);
  }
  if (args.includes("--exclude")) {
    process.stderr.write("error: unknown option '--exclude'\\n");
    process.exit(1);
  }
  const id = args[2];
  const pathIdx = args.indexOf("--path");
  const pathVal = pathIdx >= 0 ? args[pathIdx + 1] : "";
  const fed = args.includes("--federated");
  const force = args.includes("--force");
  // Real gbrain v0.60.809.0 ALWAYS rejects an already-registered id.
  if (state.sources.some((s) => s.id === id)) {
    process.stderr.write("Error [source_id_taken]: Source ID is already registered.\\n");
    process.exit(1);
  }
  // Guard 2 (canonical local_path overlap): --force NEVER bypasses Guard 2.
  const guard2 = fs.readFileSync(${JSON.stringify(guard2File)}, "utf8");
  if (guard2) {
    process.stderr.write(guard2);
    process.exit(${exitCode});
  }
  // Guard 1 (prior-import duplicate guard): --force bypasses Guard 1.
  const guard1 = fs.readFileSync(${JSON.stringify(guard1File)}, "utf8");
  if (guard1 && !force) {
    process.stderr.write(guard1);
    process.exit(${exitCode});
  }
  if (force && ${JSON.stringify(forceAddNotice)}) {
    process.stderr.write(${JSON.stringify(forceAddNotice)});
  }
  state.sources.push({ id, local_path: pathVal, federated: fed, strategy: null, page_count: 0, archived: false });
  fs.writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
}
if (args[0] === "sources" && args[1] === "set-strategy") {
  const mode = ${JSON.stringify(setStrategyMode)};
  const populateCount = ${JSON.stringify(populateOnSetStrategyFail)};
  if (populateCount > 0) {
    const target = state.sources.find((s) => s.id === args[2]);
    if (target) {
      target.page_count = populateCount;
      fs.writeFileSync(statePath, JSON.stringify(state));
    }
  }
  if (mode === "unsupported") {
    process.stderr.write("Unknown sources subcommand: set-strategy\\n");
    process.exit(2);
  }
  if (mode === "db-error") {
    process.stderr.write("Error: database is locked\\n");
    process.exit(1);
  }
  if (mode === "subcommand-usage") {
    process.stderr.write("Usage: gbrain sources set-strategy <id> <markdown|code|auto>\\n");
    process.exit(2);
  }
  const id = args[2];
  const strategy = args[3];
  if (!["markdown", "code", "auto"].includes(strategy)) {
    process.stderr.write('Error: invalid strategy "' + strategy + '". Valid: markdown, code, auto.\\n');
    process.exit(2);
  }
  const row = state.sources.find((s) => s.id === id);
  if (!row) {
    process.stderr.write('Source "' + id + '" not found.\\n');
    process.exit(4);
  }
  row.strategy = strategy;
  row.config = { ...(row.config || {}), strategy };
  fs.writeFileSync(statePath, JSON.stringify(state));
  console.log('Source "' + id + '" now syncs with strategy ' + strategy + '.');
  process.exit(0);
}
if (args[0] === "sources" && args[1] === "remove") {
  const id = args[2];
  const row = state.sources.find((s) => s.id === id);
  const racePages = ${JSON.stringify(populateOnRemove)};
  if (row && racePages > 0) {
    row.page_count = racePages;
    fs.writeFileSync(statePath, JSON.stringify(state));
  }
  // Mirrors real gbrain v0.60.809.0 checkDestructiveConfirmation:
  // --yes alone succeeds when page_count===0, and refuses (exit 5) when pages exist without --confirm-destructive.
  const hasPages = row && typeof row.page_count === "number" && row.page_count > 0;
  const hasConfirm = args.includes("--confirm-destructive");
  const hasYes = args.includes("--yes");
  if (hasPages && !hasConfirm) {
    process.stderr.write("This will permanently delete " + row.page_count + " pages. To proceed, pass --confirm-destructive\\n");
    process.exit(5);
  }
  if (!hasYes && !hasConfirm) {
    process.stderr.write("Refusing to remove without --yes or --confirm-destructive.\\n");
    process.exit(5);
  }
  if (${JSON.stringify(removeFail)}) {
    process.stderr.write("Error: failed to remove source\\n");
    process.exit(1);
  }
  state.sources = state.sources.filter((s) => s.id !== id);
  fs.writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
}
process.stderr.write("unexpected: " + args.join(" ") + "\\n");
process.exit(1);
`;
  const fakePath = join(bindir, "gbrain");
  writeFileSync(fakePath, fake);
  chmodSync(fakePath, 0o755);

  return {
    bindir,
    statePath,
    logPath,
    env: { ...process.env, PATH: `${bindir}:${process.env.PATH || ""}` },
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  };
}

describe("covering-source & overlapping_path handling", () => {
  it("coversPath matches exact, symlink, ancestor, and dot-dot-prefixed children while rejecting child/sibling paths", () => {
    const base = mkdtempSync(join(tmpdir(), "gbrain-covers-"));
    const parent = join(base, "work");
    const repo = join(parent, "svelte");
    const sibling = join(parent, "svelte-extra");
    const child = join(repo, "docs");
    const dotDotNamed = join(repo, "..notes");
    const linkRepo = join(base, "svelte-link");
    mkdirSync(child, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    mkdirSync(dotDotNamed, { recursive: true });
    symlinkSync(repo, linkRepo);

    try {
      expect(coversPath(repo, repo)).toBe(true);
      expect(coversPath(linkRepo, repo)).toBe(true);
      expect(coversPath(parent, repo)).toBe(true);
      expect(coversPath(repo, dotDotNamed)).toBe(true);
      expect(coversPath(child, repo)).toBe(false);
      expect(coversPath(sibling, repo)).toBe(false);
      expect(coversPath(repo, sibling)).toBe(false);
      expect(coversPath(null, repo)).toBe(false);
      expect(coversPath(undefined, repo)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("findCoveringSource prefers exact match over ancestor and ignores excluded, archived, null-path, and child sources", () => {
    const rows = [
      { id: "default", local_path: "/home/user/.gbrain/content/d388d5ef-e4a7-46c0-9e9e-a3450b6e328/default" },
      { id: "archived-exact", local_path: "/work/svelte", archived: true },
      { id: "archived-status", local_path: "/work/svelte", status: "archived" },
      { id: "archived-ts", local_path: "/work/svelte", archived_at: "2026-12-01T00:00:00Z" },
      { id: "root-src", local_path: "/work" },
      { id: "exact-src", local_path: "/work/svelte", archived: false },
      { id: "child-src", local_path: "/work/svelte/docs" },
      { id: "sibling-src", local_path: "/work/sv" },
    ];
    expect(isArchivedSource({ id: "a", archived: true })).toBe(true);
    expect(isArchivedSource({ id: "b", status: "archived" })).toBe(true);
    expect(isArchivedSource({ id: "c", archived: false })).toBe(false);
    expect(findCoveringSource(rows, "/work/svelte", "gstack-code-svelte-1")?.id).toBe("exact-src");
    expect(findCoveringSource(rows, "/work/svelte", "exact-src")?.id).toBe("root-src");
    expect(findCoveringSource([{ id: "archived-only", local_path: "/work/svelte", archived: true }], "/work/svelte")).toBeNull();
    expect(findCoveringSource([{ id: "child-src", local_path: "/work/svelte/docs" }], "/work/svelte")?.id).toBeUndefined();
  });

  it("readSourceStrategy reads both top-level strategy and config.strategy defensively", () => {
    expect(readSourceStrategy({ id: "a", strategy: "code" })).toBe("code");
    expect(readSourceStrategy({ id: "b", config: { strategy: "auto" } })).toBe("auto");
    expect(readSourceStrategy({ id: "c", strategy: null, config: { strategy: "markdown" } })).toBe("markdown");
    expect(readSourceStrategy({ id: "d", strategy: null, config: null })).toBeNull();
    expect(readSourceStrategy({ id: "e" })).toBeNull();
  });

  it("detects and classifies gbrain v0.60.809.0 Guard 1 (prior-import) vs Guard 2 (canonical overlap) stderr formats", () => {
    const guard1Err =
      'Error [overlapping_path]: path "/work/svelte" was already imported into source "default" ' +
      '(121 live page(s): docs/intro, docs/runes). Adding "gstack-code-svelte-1" on the same directory creates duplicate copies on sync. ' +
      "Inspect \"default\" with 'gbrain list --source default', or rerun with '--force' to register \"gstack-code-svelte-1\" alongside \"default\".\n";
    expect(isOverlappingPathError(guard1Err)).toBe(true);
    expect(isCanonicalOverlapError(guard1Err)).toBe(false);
    expect(parseOverlappingSourceIds(guard1Err)).toEqual({ all: ["default"], priorImports: ["default"] });

    const multiImportErr =
      'Error [overlapping_path]: path "/work/svelte" was already imported into source "default" (10 live page(s): a); ' +
      'source "docs-main" (2 live page(s): b). Adding "gstack-code-svelte-1" creates duplicates.';
    expect(isCanonicalOverlapError(multiImportErr)).toBe(false);
    expect(parseOverlappingSourceIds(multiImportErr)).toEqual({
      all: ["default", "docs-main"],
      priorImports: ["default", "docs-main"],
    });

    const guard2Managed =
      "Error [overlapping_path]: Sources cannot claim overlapping canonical directories. " +
      "Source 'gstack-code-svelte-1' would nest inside or around source 'workspace'. Choose a directory outside that source's checkout; nothing was changed.";
    expect(isOverlappingPathError(guard2Managed)).toBe(true);
    expect(isCanonicalOverlapError(guard2Managed)).toBe(true);
    expect(parseOverlappingSourceIds(guard2Managed)).toEqual({ all: ["workspace"], priorImports: [] });

    const guard2Unmanaged =
      'Error [overlapping_path]: path "/work/svelte" overlaps with existing source "workspace" at "/work". Overlapping sources are not allowed.';
    expect(isOverlappingPathError(guard2Unmanaged)).toBe(true);
    expect(isCanonicalOverlapError(guard2Unmanaged)).toBe(true);
    expect(parseOverlappingSourceIds(guard2Unmanaged)).toEqual({ all: ["workspace"], priorImports: [] });
  });

  it("reuses an existing exact covering source without --force and promotes null/markdown strategy to auto", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "repo-docs", local_path: "/work/svelte", page_count: 121, strategy: null, archived: false }],
    });
    try {
      const result = await ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
        federated: true,
        env: fake.env,
      });
      expect(result.changed).toBe(false);
      expect(result.reused_covering_source).toBe(true);
      expect(result.covering_scope).toBe("exact");
      expect(result.source_id).toBe("repo-docs");
      expect(result.strategy).toBe("auto");
      expect(result.state).toEqual({ status: "match", registered_path: "/work/svelte" });

      const log = readFileSync(fake.logPath, "utf-8");
      expect(log).not.toContain("sources add");
      expect(log).not.toContain("--force");
      expect(log).toContain("sources set-strategy repo-docs auto");

      const finalState = JSON.parse(readFileSync(fake.statePath, "utf-8"));
      expect(finalState.sources).toHaveLength(1);
      expect(finalState.sources[0]).toMatchObject({ id: "repo-docs", strategy: "auto", page_count: 121 });
    } finally {
      fake.cleanup();
    }
  });

  it("promotes covering source with config.strategy=markdown to auto and skips set-strategy when already auto", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "repo-docs", local_path: "/work/svelte", page_count: 42, config: { strategy: "markdown" } }],
    });
    try {
      const r1 = await ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
        federated: true,
        env: fake.env,
      });
      expect(r1.source_id).toBe("repo-docs");
      expect(r1.strategy).toBe("auto");
      expect(readFileSync(fake.logPath, "utf-8")).toContain("sources set-strategy repo-docs auto");

      writeFileSync(fake.logPath, "");
      const r2 = await ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
        federated: true,
        env: fake.env,
      });
      expect(r2.source_id).toBe("repo-docs");
      expect(r2.strategy).toBe("auto");
      expect(readFileSync(fake.logPath, "utf-8")).not.toContain("set-strategy");
    } finally {
      fake.cleanup();
    }
  });

  it("warns without destroying covering source when older gbrain lacks sources set-strategy", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "repo-docs", local_path: "/work/svelte", page_count: 121, strategy: null }],
      setStrategyMode: "unsupported",
    });
    try {
      const result = await ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
        federated: true,
        env: fake.env,
      });
      expect(result.reused_covering_source).toBe(true);
      expect(result.source_id).toBe("repo-docs");
      expect(result.strategy).toBeUndefined();
      const log = readFileSync(fake.logPath, "utf-8");
      expect(log).not.toContain("sources add");
      expect(log).not.toContain("sources remove");
      expect(log).not.toContain("--force");
    } finally {
      fake.cleanup();
    }
  });

  it("reuses an existing ancestor source covering the path without calling sources add, --force, or mutating ancestor strategy", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "monorepo", local_path: "/work", page_count: 400, strategy: null }],
    });
    try {
      const result = await ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
        federated: true,
        env: fake.env,
      });
      expect(result.changed).toBe(false);
      expect(result.reused_covering_source).toBe(true);
      expect(result.covering_scope).toBe("ancestor");
      expect(result.source_id).toBe("monorepo");
      expect(result.state).toEqual({ status: "match", registered_path: "/work" });

      const log = readFileSync(fake.logPath, "utf-8");
      expect(log).not.toContain("sources add");
      expect(log).not.toContain("--force");
      expect(log).not.toContain("set-strategy");
    } finally {
      fake.cleanup();
    }
  });

  it("recovers from real gbrain v0.60.809.0 Guard 1 prior-import overlapping_path (default at ~/.gbrain/content/<uuid>/default) via add --force + set-strategy code", async () => {
    const defaultContentPath = "/home/user/.gbrain/content/d388d5ef-e4a7-46c0-9e9e-a3450b6e328/default";
    const fake = makeOverlapFakeGbrain({
      sources: [
        {
          id: "default",
          local_path: defaultContentPath,
          federated: true,
          page_count: 121,
          strategy: null,
          archived: false,
        },
      ],
      guard1Error:
        'Error [overlapping_path]: path "/work/svelte" was already imported into source "default" ' +
        '(121 live page(s): docs/01-intro, docs/02-runes). Adding "gstack-code-svelte-1234" on the same directory creates duplicate copies on sync. ' +
        "Inspect \"default\" with 'gbrain list --source default', or rerun with '--force' to register \"gstack-code-svelte-1234\" alongside \"default\".\n",
      overlapExitCode: 16,
      forceAddStderrNotice:
        "[gbrain] Warning: 121 page(s) from this directory already exist in source 'default'.\n",
    });
    try {
      const result = await ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
        federated: true,
        env: fake.env,
        autopilotProbe: { lockPaths: [], processRunning: () => false },
        removeDecision: { keepStorage: false },
      });
      expect(result.changed).toBe(true);
      expect(result.reused_covering_source).toBeUndefined();
      expect(result.forced_code_only).toBe(true);
      expect(result.source_id).toBe("gstack-code-svelte-1234");
      expect(result.strategy).toBe("code");
      expect(result.state).toEqual({ status: "match", registered_path: "/work/svelte" });

      const lines = readFileSync(fake.logPath, "utf-8").trim().split("\n");
      const addIdx = lines.indexOf("sources add gstack-code-svelte-1234 --path /work/svelte --federated");
      const forceIdx = lines.indexOf("sources add gstack-code-svelte-1234 --path /work/svelte --federated --force");
      const stratIdx = lines.indexOf("sources set-strategy gstack-code-svelte-1234 code");
      expect(addIdx).toBeGreaterThan(-1);
      expect(forceIdx).toBeGreaterThan(addIdx);
      expect(stratIdx).toBeGreaterThan(forceIdx);
      expect(lines.some((l) => l.startsWith("sources add default"))).toBe(false);

      const finalState = JSON.parse(readFileSync(fake.statePath, "utf-8"));
      expect(finalState.sources).toHaveLength(2);
      expect(finalState.sources[0]).toMatchObject({
        id: "default",
        local_path: defaultContentPath,
        federated: true,
        page_count: 121,
      });
      expect(finalState.sources[1]).toMatchObject({
        id: "gstack-code-svelte-1234",
        local_path: "/work/svelte",
        federated: true,
        strategy: "code",
      });
    } finally {
      fake.cleanup();
    }
  });

  it("fails closed and rolls back the --force source if set-strategy code fails (unsupported older gbrain)", async () => {
    const defaultContentPath = "/home/user/.gbrain/content/d388d5ef-e4a7-46c0-9e9e-a3450b6e328/default";
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "default", local_path: defaultContentPath, federated: true, page_count: 121, strategy: null }],
      guard1Error:
        'Error [overlapping_path]: path "/work/svelte" was already imported into source "default" (121 live page(s): docs/01-intro).\n',
      setStrategyMode: "unsupported",
    });
    try {
      await expect(
        ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
          federated: true,
          env: fake.env,
          autopilotProbe: { lockPaths: [], processRunning: () => false },
          removeDecision: { keepStorage: false },
        }),
      ).rejects.toThrow(/set-strategy.*rolled back/i);

      const log = readFileSync(fake.logPath, "utf-8");
      expect(log).toContain("sources add gstack-code-svelte-1234 --path /work/svelte --federated --force");
      expect(log).toContain("sources set-strategy gstack-code-svelte-1234 code");
      expect(log).toContain("sources remove gstack-code-svelte-1234 --yes");
      expect(log).not.toContain("--confirm-destructive");

      const finalState = JSON.parse(readFileSync(fake.statePath, "utf-8"));
      expect(finalState.sources).toHaveLength(1);
      expect(finalState.sources[0].id).toBe("default");
    } finally {
      fake.cleanup();
    }
  });

  it("fails closed and rolls back the --force source if set-strategy code fails with a DB error", async () => {
    const defaultContentPath = "/home/user/.gbrain/content/d388d5ef-e4a7-46c0-9e9e-a3450b6e328/default";
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "default", local_path: defaultContentPath, federated: true, page_count: 121, strategy: null }],
      guard1Error:
        'Error [overlapping_path]: path "/work/svelte" was already imported into source "default" (121 live page(s): docs/01-intro).\n',
      setStrategyMode: "db-error",
    });
    try {
      await expect(
        ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
          federated: true,
          env: fake.env,
          autopilotProbe: { lockPaths: [], processRunning: () => false },
          removeDecision: { keepStorage: false },
        }),
      ).rejects.toThrow(/database is locked.*rolled back/i);

      const finalState = JSON.parse(readFileSync(fake.statePath, "utf-8"));
      expect(finalState.sources).toHaveLength(1);
      expect(finalState.sources[0].id).toBe("default");
    } finally {
      fake.cleanup();
    }
  });

  it("surfaces rollback failure clearly when both set-strategy and rollback remove fail after --force", async () => {
    const defaultContentPath = "/home/user/.gbrain/content/d388d5ef-e4a7-46c0-9e9e-a3450b6e328/default";
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "default", local_path: defaultContentPath, federated: true, page_count: 121, strategy: null }],
      guard1Error:
        'Error [overlapping_path]: path "/work/svelte" was already imported into source "default" (121 live page(s): docs/01-intro).\n',
      setStrategyMode: "db-error",
      removeFail: true,
    });
    try {
      await expect(
        ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
          federated: true,
          env: fake.env,
          autopilotProbe: { lockPaths: [], processRunning: () => false },
          removeDecision: { keepStorage: false },
        }),
      ).rejects.toThrow(/rollback remove.*also failed.*remove "gstack-code-svelte-1234" manually/i);
    } finally {
      fake.cleanup();
    }
  });

  it("refuses --force on Guard 2 managed canonical directory overlap (child subdir source) and re-throws clearly", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "svelte-docs", local_path: "/work/svelte/docs", page_count: 40 }],
      guard2Error:
        "Error [overlapping_path]: Sources cannot claim overlapping canonical directories. " +
        "Source 'gstack-code-svelte-1234' would nest inside or around source 'svelte-docs'.\n",
      overlapExitCode: 16,
    });
    try {
      await expect(
        ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
          federated: true,
          env: fake.env,
        }),
      ).rejects.toThrow(/Sources cannot claim overlapping canonical directories/);

      const log = readFileSync(fake.logPath, "utf-8");
      expect(log).not.toContain("--force");
    } finally {
      fake.cleanup();
    }
  });

  it("recovers Guard 2 race by reusing a concurrently-registered covering source and promoting strategy to auto without --force", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "default", local_path: "/home/user/.gbrain/content/uuid/default", page_count: 10 }],
      sourcesAfterFirstList: [
        { id: "default", local_path: "/home/user/.gbrain/content/uuid/default", page_count: 10 },
        { id: "concurrent-svelte", local_path: "/work/svelte", page_count: 5, strategy: "markdown", archived: false },
      ],
      guard2Error:
        "Error [overlapping_path]: Sources cannot claim overlapping canonical directories. " +
        "Source 'gstack-code-svelte-1234' would nest inside or around source 'concurrent-svelte'.\n",
    });
    try {
      const result = await ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
        federated: true,
        env: fake.env,
      });
      expect(result.reused_covering_source).toBe(true);
      expect(result.source_id).toBe("concurrent-svelte");
      expect(result.strategy).toBe("auto");
      const log = readFileSync(fake.logPath, "utf-8");
      expect(log).not.toContain("--force");
      expect(log).toContain("sources set-strategy concurrent-svelte auto");
    } finally {
      fake.cleanup();
    }
  });

  it("persists set-strategy code on fresh gstack-code-* registration (and honors explicit auto)", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "default", local_path: "/home/user/.gbrain/content/uuid/default", page_count: 5 }],
    });
    try {
      const r1 = await ensureSourceRegistered("gstack-code-fresh", "/work/fresh", {
        federated: true,
        env: fake.env,
      });
      expect(r1.changed).toBe(true);
      expect(r1.source_id).toBe("gstack-code-fresh");
      expect(r1.strategy).toBe("code");
      const log1 = readFileSync(fake.logPath, "utf-8");
      expect(log1).toContain("sources add gstack-code-fresh --path /work/fresh --federated");
      expect(log1).toContain("sources set-strategy gstack-code-fresh code");
      expect(log1).not.toContain("--force");

      const r2 = await ensureSourceRegistered("gstack-code-auto", "/work/auto-repo", {
        federated: true,
        strategy: "auto",
        env: fake.env,
      });
      expect(r2.changed).toBe(true);
      expect(r2.strategy).toBe("auto");
      expect(readFileSync(fake.logPath, "utf-8")).toContain("sources set-strategy gstack-code-auto auto");

      writeFileSync(fake.logPath, "");
      const r3 = await ensureSourceRegistered("gstack-artifacts-me", "/work/artifacts", {
        federated: true,
        env: fake.env,
      });
      expect(r3.changed).toBe(true);
      expect(r3.strategy).toBeUndefined();
      expect(readFileSync(fake.logPath, "utf-8")).not.toContain("set-strategy");
    } finally {
      fake.cleanup();
    }
  });

  it("tolerates older gbrain binaries lacking set-strategy on fresh non-force registration with a warning", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "default", local_path: "/home/user/.gbrain/content/uuid/default", page_count: 5 }],
      setStrategyMode: "unsupported",
    });
    try {
      const result = await ensureSourceRegistered("gstack-code-legacy", "/work/legacy", {
        federated: true,
        env: fake.env,
      });
      expect(result.changed).toBe(true);
      expect(result.source_id).toBe("gstack-code-legacy");
      expect(result.strategy).toBeUndefined();
      const log = readFileSync(fake.logPath, "utf-8");
      expect(log).toContain("sources add gstack-code-legacy --path /work/legacy --federated");
      expect(log).toContain("sources set-strategy gstack-code-legacy code");
      expect(log).not.toContain("sources remove");
    } finally {
      fake.cleanup();
    }
  });

  it("self-heals an already-matched gstack-code-* source whose persisted strategy is null/markdown", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "gstack-code-existing", local_path: "/work/existing", page_count: 5, strategy: null }],
    });
    try {
      const r1 = await ensureSourceRegistered("gstack-code-existing", "/work/existing", {
        federated: true,
        env: fake.env,
      });
      expect(r1.changed).toBe(false);
      expect(r1.strategy).toBe("code");
      expect(readFileSync(fake.logPath, "utf-8")).toContain("sources set-strategy gstack-code-existing code");

      // Steady state: strategy=code is now persisted, so no further set-strategy call runs.
      writeFileSync(fake.logPath, "");
      const r2 = await ensureSourceRegistered("gstack-code-existing", "/work/existing", {
        federated: true,
        env: fake.env,
      });
      expect(r2.changed).toBe(false);
      expect(r2.strategy).toBe("code");
      expect(readFileSync(fake.logPath, "utf-8")).not.toContain("set-strategy");
    } finally {
      fake.cleanup();
    }
  });

  it("ignores archived sources at the same path when registering a fresh code source", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [
        { id: "old-archived", local_path: "/work/svelte", page_count: 10, archived: true },
      ],
    });
    try {
      const result = await ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
        federated: true,
        env: fake.env,
      });
      expect(result.changed).toBe(true);
      expect(result.reused_covering_source).toBeUndefined();
      expect(result.source_id).toBe("gstack-code-svelte-1234");
      expect(result.strategy).toBe("code");
    } finally {
      fake.cleanup();
    }
  });

  it("preserves drift re-registration and persists set-strategy code when a source moved to a non-overlapping path", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [
        { id: "default", local_path: "/home/user/.gbrain/content/uuid/default", page_count: 10 },
        { id: "gstack-code-foo", local_path: "/old/path", page_count: 5, strategy: "code" },
      ],
    });
    try {
      const result = await ensureSourceRegistered("gstack-code-foo", "/new/path", {
        federated: true,
        env: fake.env,
        autopilotProbe: { lockPaths: [], processRunning: () => false },
        removeDecision: { keepStorage: false },
      });
      expect(result.changed).toBe(true);
      expect(result.reused_covering_source).toBeUndefined();
      expect(result.source_id).toBe("gstack-code-foo");
      expect(result.strategy).toBe("code");
      expect(result.state).toEqual({ status: "match", registered_path: "/new/path" });

      const log = readFileSync(fake.logPath, "utf-8");
      expect(log).toContain("sources remove gstack-code-foo --yes --confirm-destructive");
      expect(log).toContain("sources add gstack-code-foo --path /new/path --federated");
      expect(log).toContain("sources set-strategy gstack-code-foo code");
      expect(log).not.toContain("--force");
    } finally {
      fake.cleanup();
    }
  });

  it("refuses Guard 1 --force registration when autopilot is active (never creates an unguarded row)", async () => {
    const defaultContentPath = "/home/user/.gbrain/content/d388d5ef-e4a7-46c0-9e9e-a3450b6e328/default";
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "default", local_path: defaultContentPath, federated: true, page_count: 121, strategy: null }],
      guard1Error:
        'Error [overlapping_path]: path "/work/svelte" was already imported into source "default" (121 live page(s): docs/01-intro).\n',
    });
    try {
      await expect(
        ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
          federated: true,
          env: fake.env,
          autopilotProbe: { lockPaths: [], processRunning: () => true },
        }),
      ).rejects.toThrow(/refusing --force code registration.*autopilot active/i);

      const log = readFileSync(fake.logPath, "utf-8");
      expect(log).not.toContain("--force");
      const finalState = JSON.parse(readFileSync(fake.statePath, "utf-8"));
      expect(finalState.sources).toHaveLength(1);
    } finally {
      fake.cleanup();
    }
  });

  it("refuses rollback removal if another sync already populated pages during a failing set-strategy", async () => {
    const defaultContentPath = "/home/user/.gbrain/content/d388d5ef-e4a7-46c0-9e9e-a3450b6e328/default";
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "default", local_path: defaultContentPath, federated: true, page_count: 121, strategy: null }],
      guard1Error:
        'Error [overlapping_path]: path "/work/svelte" was already imported into source "default" (121 live page(s): docs/01-intro).\n',
      setStrategyMode: "db-error",
      populateOnSetStrategyFail: 17,
    });
    try {
      await expect(
        ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
          federated: true,
          env: fake.env,
          autopilotProbe: { lockPaths: [], processRunning: () => false },
          removeDecision: { keepStorage: false },
        }),
      ).rejects.toThrow(/skipped rollback remove.*page_count=17/i);

      const log = readFileSync(fake.logPath, "utf-8");
      expect(log).not.toContain("sources remove");
      const finalState = JSON.parse(readFileSync(fake.statePath, "utf-8"));
      expect(finalState.sources).toHaveLength(2);
      expect(finalState.sources[1]).toMatchObject({ id: "gstack-code-svelte-1234", page_count: 17 });
    } finally {
      fake.cleanup();
    }
  });

  it("ensureCodeSourceStrategy reconciles gstack-code-* pins with unset/markdown strategy without touching operator pins", () => {
    const fake = makeOverlapFakeGbrain({
      sources: [
        { id: "gstack-code-pinned", local_path: "/work/pinned", page_count: 12, strategy: null },
        { id: "client-acme-app", local_path: "/work/acme", page_count: 8, strategy: null },
      ],
    });
    try {
      expect(ensureCodeSourceStrategy("client-acme-app", fake.env)).toBeUndefined();
      expect(readFileSync(fake.logPath, "utf-8")).not.toContain("set-strategy client-acme-app");

      expect(ensureCodeSourceStrategy("gstack-code-pinned", fake.env)).toBe("code");
      expect(readFileSync(fake.logPath, "utf-8")).toContain("sources set-strategy gstack-code-pinned code");

      // Second call is a pure no-op once strategy=code is persisted.
      writeFileSync(fake.logPath, "");
      expect(ensureCodeSourceStrategy("gstack-code-pinned", fake.env, "/work/pinned")).toBe("code");
      expect(readFileSync(fake.logPath, "utf-8")).not.toContain("set-strategy");

      // Path mismatch prevents mutating a source registered at a different path.
      expect(ensureCodeSourceStrategy("gstack-code-pinned", fake.env, "/work/other")).toBeUndefined();
    } finally {
      fake.cleanup();
    }
  });

  it("omits --confirm-destructive on rollback so gbrain blocks removal if pages arrive in the TOCTOU window", async () => {
    const defaultContentPath = "/home/user/.gbrain/content/d388d5ef-e4a7-46c0-9e9e-a3450b6e328/default";
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "default", local_path: defaultContentPath, federated: true, page_count: 121, strategy: null }],
      guard1Error:
        'Error [overlapping_path]: path "/work/svelte" was already imported into source "default" (121 live page(s): docs/01-intro).\n',
      setStrategyMode: "db-error",
      populateOnRemove: 9,
    });
    try {
      await expect(
        ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
          federated: true,
          env: fake.env,
          autopilotProbe: { lockPaths: [], processRunning: () => false },
          removeDecision: { keepStorage: false },
        }),
      ).rejects.toThrow(/rollback remove.*also failed.*pass --confirm-destructive/i);

      const log = readFileSync(fake.logPath, "utf-8");
      expect(log).not.toContain("--confirm-destructive");
      const finalState = JSON.parse(readFileSync(fake.statePath, "utf-8"));
      expect(finalState.sources).toHaveLength(2);
      expect(finalState.sources[1]).toMatchObject({ id: "gstack-code-svelte-1234", page_count: 9 });
    } finally {
      fake.cleanup();
    }
  });

  it("reuseCoveringSource throws on operational DB errors (and on set-strategy usage errors), warns only on unsupported CLI, and promotes gstack-code-* to code", async () => {
    const fakeDbErr = makeOverlapFakeGbrain({
      sources: [{ id: "svelte-docs", local_path: "/work/svelte", page_count: 20, strategy: null }],
      setStrategyMode: "db-error",
    });
    const fakeSubUsage = makeOverlapFakeGbrain({
      sources: [{ id: "svelte-docs", local_path: "/work/svelte", page_count: 20, strategy: null }],
      setStrategyMode: "subcommand-usage",
    });
    const fakeOldCli = makeOverlapFakeGbrain({
      sources: [{ id: "svelte-docs", local_path: "/work/svelte", page_count: 20, strategy: null }],
      setStrategyMode: "unsupported",
    });
    const fakeCodeCovering = makeOverlapFakeGbrain({
      sources: [{ id: "gstack-code-svelte-old", local_path: "/work/svelte", page_count: 20, strategy: null }],
    });
    try {
      await expect(
        ensureSourceRegistered("gstack-code-svelte-new", "/work/svelte", { federated: true, env: fakeDbErr.env }),
      ).rejects.toThrow(/database is locked/);

      await expect(
        ensureSourceRegistered("gstack-code-svelte-new", "/work/svelte", { federated: true, env: fakeSubUsage.env }),
      ).rejects.toThrow(/Usage: gbrain sources set-strategy/);

      const oldRes = await ensureSourceRegistered("gstack-code-svelte-new", "/work/svelte", {
        federated: true,
        env: fakeOldCli.env,
      });
      expect(oldRes.reused_covering_source).toBe(true);
      expect(oldRes.source_id).toBe("svelte-docs");
      expect(oldRes.strategy).toBeUndefined();

      // Unrelated covering source (even with a gstack-code-* prefix) promotes to "auto", not "code" (#4).
      const codeCovRes = await ensureSourceRegistered("gstack-code-svelte-new", "/work/svelte", {
        federated: true,
        env: fakeCodeCovering.env,
      });
      expect(codeCovRes.reused_covering_source).toBe(true);
      expect(codeCovRes.source_id).toBe("gstack-code-svelte-old");
      expect(codeCovRes.strategy).toBe("auto");
      expect(readFileSync(fakeCodeCovering.logPath, "utf-8")).toContain("sources set-strategy gstack-code-svelte-old auto");
    } finally {
      fakeDbErr.cleanup();
      fakeSubUsage.cleanup();
      fakeOldCli.cleanup();
      fakeCodeCovering.cleanup();
    }
  });

  it("throws on operational DB errors in the existing-match branch and pinned reconcile (warns only on unsupported CLI)", async () => {
    const fakeMatchDbErr = makeOverlapFakeGbrain({
      sources: [{ id: "gstack-code-retry", local_path: "/work/retry", page_count: 9, strategy: null }],
      setStrategyMode: "db-error",
    });
    const fakeMatchOldCli = makeOverlapFakeGbrain({
      sources: [{ id: "gstack-code-retry", local_path: "/work/retry", page_count: 9, strategy: null }],
      setStrategyMode: "unsupported",
    });
    try {
      await expect(
        ensureSourceRegistered("gstack-code-retry", "/work/retry", { federated: true, env: fakeMatchDbErr.env }),
      ).rejects.toThrow(/database is locked/);

      expect(() => ensureCodeSourceStrategy("gstack-code-retry", fakeMatchDbErr.env, "/work/retry")).toThrow(
        /database is locked/,
      );

      const oldRes = await ensureSourceRegistered("gstack-code-retry", "/work/retry", {
        federated: true,
        env: fakeMatchOldCli.env,
      });
      expect(oldRes.changed).toBe(false);
      expect(oldRes.strategy).toBeUndefined();
      expect(ensureCodeSourceStrategy("gstack-code-retry", fakeMatchOldCli.env, "/work/retry")).toBeUndefined();
    } finally {
      fakeMatchDbErr.cleanup();
      fakeMatchOldCli.cleanup();
    }
  });

  it("skips covering-source strategy promotion on URL-managed sources unless allowUrlStrategyPromotion is true", async () => {
    const fakeUrl = makeOverlapFakeGbrain({
      sources: [
        {
          id: "url-docs",
          local_path: "/work/url-repo",
          page_count: 25,
          strategy: "markdown",
          config: { remote_url: "https://github.com/org/repo.git" },
        },
      ],
    });
    try {
      const r1 = await ensureSourceRegistered("gstack-code-url-1", "/work/url-repo", {
        federated: true,
        env: fakeUrl.env,
      });
      expect(r1.reused_covering_source).toBe(true);
      expect(r1.source_id).toBe("url-docs");
      expect(r1.strategy).toBeUndefined();
      expect(readFileSync(fakeUrl.logPath, "utf-8")).not.toContain("set-strategy");

      const r2 = await ensureSourceRegistered("gstack-code-url-1", "/work/url-repo", {
        federated: true,
        allowUrlStrategyPromotion: true,
        env: fakeUrl.env,
      });
      expect(r2.reused_covering_source).toBe(true);
      expect(r2.strategy).toBe("auto");
      expect(readFileSync(fakeUrl.logPath, "utf-8")).toContain("sources set-strategy url-docs auto");
    } finally {
      fakeUrl.cleanup();
    }
  });

  it("fails clearly instead of colliding with source_id_taken when the same source id is archived", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "gstack-code-archived-same", local_path: "/work/same", page_count: 4, archived: true }],
    });
    try {
      await expect(
        ensureSourceRegistered("gstack-code-archived-same", "/work/same", { federated: true, env: fake.env }),
      ).rejects.toThrow(/is archived.*sources restore gstack-code-archived-same/i);
      expect(readFileSync(fake.logPath, "utf-8")).not.toContain("sources add");
    } finally {
      fake.cleanup();
    }
  });
});
