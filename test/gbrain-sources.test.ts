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
  ensureSourceRegistered,
  findCoveringSource,
  isOverlappingPathError,
  parseOverlappingSourceIds,
  probeSource,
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

interface OverlapFakeOpts {
  sources: Array<{ id: string; local_path?: string | null; federated?: boolean; page_count?: number }>;
  /** Emit gbrain v0.60.809.0 Error [overlapping_path] on sources add for ids not in allowAddIds. */
  overlapError?: string;
  overlapExitCode?: number;
  allowAttachIds?: string[];
}

function makeOverlapFakeGbrain(opts: OverlapFakeOpts): FakeGbrainSetup {
  const tmp = mkdtempSync(join(tmpdir(), "gbrain-sources-overlap-"));
  const bindir = join(tmp, "bin");
  mkdirSync(bindir, { recursive: true });
  const statePath = join(tmp, "state.json");
  const logPath = join(tmp, "calls.log");
  writeFileSync(statePath, JSON.stringify({ sources: opts.sources }));
  writeFileSync(logPath, "");
  const errFile = join(tmp, "overlap.err");
  writeFileSync(errFile, opts.overlapError ?? "");
  const allowSet = new Set(opts.allowAttachIds ?? []);
  const exitCode = opts.overlapExitCode ?? 16;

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
  console.log(JSON.stringify(state));
  process.exit(0);
}
if (args[0] === "sources" && args[1] === "add") {
  const id = args[2];
  const pathIdx = args.indexOf("--path");
  const pathVal = pathIdx >= 0 ? args[pathIdx + 1] : "";
  const fed = args.includes("--federated");
  const force = args.includes("--force");
  const allow = new Set(${JSON.stringify([...allowSet])});
  if (!allow.has(id) && !force) {
    process.stderr.write(fs.readFileSync(${JSON.stringify(errFile)}, "utf8"));
    process.exit(${exitCode});
  }
  const existing = state.sources.find((s) => s.id === id);
  if (existing) {
    existing.local_path = pathVal;
    if (fed) existing.federated = true;
  } else {
    state.sources.push({ id, local_path: pathVal, federated: fed, page_count: 0 });
  }
  fs.writeFileSync(statePath, JSON.stringify(state));
  process.exit(0);
}
if (args[0] === "sources" && args[1] === "remove") {
  const id = args[2];
  if (!args.includes("--confirm-destructive")) {
    process.stderr.write("To proceed, pass --confirm-destructive\\n");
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

  it("findCoveringSource prefers exact match over ancestor and ignores excluded, null-path, and child sources", () => {
    const rows = [
      { id: "default", local_path: undefined },
      { id: "root-src", local_path: "/work" },
      { id: "exact-src", local_path: "/work/svelte" },
      { id: "child-src", local_path: "/work/svelte/docs" },
      { id: "sibling-src", local_path: "/work/sv" },
    ];
    expect(findCoveringSource(rows, "/work/svelte", "gstack-code-svelte-1")?.id).toBe("exact-src");
    expect(findCoveringSource(rows, "/work/svelte", "exact-src")?.id).toBe("root-src");
    expect(findCoveringSource([{ id: "child-src", local_path: "/work/svelte/docs" }], "/work/svelte")?.id).toBeUndefined();
  });

  it("detects and parses gbrain v0.60.809.0 overlapping_path stderr formats", () => {
    const importErr = `Error [overlapping_path]: path "/work/svelte" was already imported into source "default"\n(121 live page(s): docs/intro, docs/runes). Re-run with --force to allow overlapping sources, or remove the\nconflicting pages/source first.\n`;
    expect(isOverlappingPathError(importErr)).toBe(true);
    expect(parseOverlappingSourceIds(importErr)).toEqual({ all: ["default"], priorImports: ["default"] });

    const multiImportErr = `Error [overlapping_path]: path "/work/svelte" was already imported into source "default" (10 live page(s): a); source "docs-main" (2 live page(s): b). Adding "gstack-code-svelte-1" creates duplicates.`;
    expect(parseOverlappingSourceIds(multiImportErr)).toEqual({
      all: ["default", "docs-main"],
      priorImports: ["default", "docs-main"],
    });

    const overlapErr = `Error [overlapping_path]: path "/work/svelte" overlaps with existing source "workspace" at "/work". Overlapping sources are not allowed.`;
    expect(isOverlappingPathError(overlapErr)).toBe(true);
    expect(parseOverlappingSourceIds(overlapErr)).toEqual({ all: ["workspace"], priorImports: [] });
  });

  it("reuses an existing source already covering the exact path without calling sources add or --force", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "default", local_path: "/work/svelte", page_count: 121 }],
    });
    try {
      const result = await ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
        federated: true,
        env: fake.env,
      });
      expect(result.changed).toBe(false);
      expect(result.reused_covering_source).toBe(true);
      expect(result.covering_scope).toBe("exact");
      expect(result.source_id).toBe("default");
      expect(result.state).toEqual({ status: "match", registered_path: "/work/svelte" });

      const log = readFileSync(fake.logPath, "utf-8");
      expect(log).not.toContain("sources add");
      expect(log).not.toContain("--force");
    } finally {
      fake.cleanup();
    }
  });

  it("reuses an existing ancestor source covering the path without calling sources add or --force", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "monorepo", local_path: "/work", page_count: 400 }],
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
    } finally {
      fake.cleanup();
    }
  });

  it("recovers from gbrain v0.60.809.0 Error [overlapping_path] when default has prior imports (local_path=null) without --force", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "default", local_path: null, page_count: 121 }],
      overlapError:
        'Error [overlapping_path]: path "/work/svelte" was already imported into source "default"\n' +
        "(121 live page(s): docs/01-intro, docs/02-runes). Re-run with --force to allow overlapping sources, or remove the\n" +
        "conflicting pages/source first.\n",
      overlapExitCode: 16,
      allowAttachIds: ["default"],
    });
    try {
      const result = await ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
        federated: true,
        env: fake.env,
      });
      expect(result.changed).toBe(true);
      expect(result.reused_covering_source).toBe(true);
      expect(result.covering_scope).toBe("exact");
      expect(result.source_id).toBe("default");
      expect(result.state).toEqual({ status: "match", registered_path: "/work/svelte" });

      const log = readFileSync(fake.logPath, "utf-8");
      expect(log).toContain("sources add gstack-code-svelte-1234 --path /work/svelte --federated");
      expect(log).toContain("sources add default --path /work/svelte");
      // Existing source federation setting must be preserved (no --federated added to default).
      expect(log).not.toContain("sources add default --path /work/svelte --federated");
      expect(log).not.toContain("--force");

      const finalState = JSON.parse(readFileSync(fake.statePath, "utf-8"));
      expect(finalState.sources).toHaveLength(1);
      expect(finalState.sources[0]).toMatchObject({ id: "default", local_path: "/work/svelte", page_count: 121 });
      expect(finalState.sources[0].federated).toBeUndefined();
    } finally {
      fake.cleanup();
    }
  });

  it("preserves federated=true when attaching local_path to an already-federated path-less source", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "default", local_path: null, page_count: 14, federated: true } as any],
      overlapError:
        'Error [overlapping_path]: path "/work/svelte" was already imported into source "default"\n' +
        "(14 live page(s): docs/01-intro). Re-run with --force to allow overlapping sources, or remove the\n" +
        "conflicting pages/source first.\n",
      overlapExitCode: 16,
      allowAttachIds: ["default"],
    });
    try {
      const result = await ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
        federated: true,
        env: fake.env,
      });
      expect(result.reused_covering_source).toBe(true);
      expect(result.covering_scope).toBe("exact");
      expect(result.source_id).toBe("default");
      const finalState = JSON.parse(readFileSync(fake.statePath, "utf-8"));
      expect(finalState.sources[0]).toMatchObject({
        id: "default",
        local_path: "/work/svelte",
        federated: true,
      });
    } finally {
      fake.cleanup();
    }
  });

  it("refuses to reuse a child subdirectory source on overlapping_path (throws without --force)", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [{ id: "svelte-docs", local_path: "/work/svelte/docs", page_count: 40 }],
      overlapError:
        'Error [overlapping_path]: path "/work/svelte" overlaps with existing source "svelte-docs" at "/work/svelte/docs". Overlapping sources are not allowed.\n',
      overlapExitCode: 16,
    });
    try {
      await expect(
        ensureSourceRegistered("gstack-code-svelte-1234", "/work/svelte", {
          federated: true,
          env: fake.env,
        }),
      ).rejects.toThrow(/overlapping_path/);

      const log = readFileSync(fake.logPath, "utf-8");
      expect(log).not.toContain("--force");
    } finally {
      fake.cleanup();
    }
  });

  it("preserves drift re-registration when the source genuinely moved to a non-overlapping path", async () => {
    const fake = makeOverlapFakeGbrain({
      sources: [
        { id: "default", local_path: "/other/brain", page_count: 10 },
        { id: "gstack-code-foo", local_path: "/old/path", page_count: 5 },
      ],
      allowAttachIds: ["gstack-code-foo"],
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
      expect(result.state).toEqual({ status: "match", registered_path: "/new/path" });

      const log = readFileSync(fake.logPath, "utf-8");
      expect(log).toContain("sources remove gstack-code-foo --yes --confirm-destructive");
      expect(log).toContain("sources add gstack-code-foo --path /new/path --federated");
      expect(log).not.toContain("--force");
    } finally {
      fake.cleanup();
    }
  });
});
