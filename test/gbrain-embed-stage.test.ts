/**
 * Deterministic unit and subprocess tests for the incremental --embed stage
 * in bin/gstack-gbrain-sync.ts.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";

import { bunIsolationArgs } from "../lib/bun-isolation";
import {
  classifyEmbedOutcome,
  countSyncedPagesWritten,
  decideEmbed,
  formatStage,
  parseCodeSyncChanges,
  parseEmbeddedCount,
  runEmbed,
  sanitizeEmbedReason,
  type CliArgs,
} from "../bin/gstack-gbrain-sync";
import { computeNetImported } from "../bin/gstack-memory-ingest";

async function withRestoredEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void> | void,
): Promise<void> {
  const prev = new Map<string, string | undefined>();
  for (const key of Object.keys(overrides)) {
    prev.set(key, process.env[key]);
    const next = overrides[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
  try {
    await fn();
  } finally {
    for (const [key, val] of prev.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "bin", "gstack-gbrain-sync.ts");

function makeArgs(overrides: Partial<CliArgs> = {}): CliArgs {
  return {
    mode: "incremental",
    quiet: false,
    noCode: false,
    noMemory: false,
    noBrainSync: false,
    codeOnly: false,
    dream: false,
    noDream: false,
    embed: false,
    allowReclone: false,
    ...overrides,
  };
}

function runSyncCli(
  cliArgs: string[],
  opts: { cwd?: string; env?: Record<string, string> } = {},
) {
  return spawnSync(process.execPath, [...bunIsolationArgs(), "run", SCRIPT, ...cliArgs], {
    encoding: "utf-8",
    timeout: 60_000,
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
  });
}

describe("incremental --embed pure helpers", () => {
  test("decideEmbed gates on --embed, non-dry-run mode, and >0 pages written", () => {
    expect(decideEmbed(makeArgs({ embed: false }), 3)).toEqual({ run: false, reason: "disabled" });
    expect(decideEmbed(makeArgs({ embed: undefined }), 3)).toEqual({ run: false, reason: "disabled" });
    expect(decideEmbed(makeArgs({ embed: true, mode: "dry-run" }), 3)).toEqual({ run: false, reason: "dry-run" });
    expect(decideEmbed(makeArgs({ embed: true }), 0)).toEqual({ run: false, reason: "no-changes" });
    expect(decideEmbed(makeArgs({ embed: true }), -2)).toEqual({ run: false, reason: "no-changes" });
    expect(decideEmbed(makeArgs({ embed: true }), Number.NaN)).toEqual({ run: false, reason: "no-changes" });
    expect(decideEmbed(makeArgs({ embed: true }), 4)).toEqual({ run: true, pagesWritten: 4 });
    expect(decideEmbed(makeArgs({ embed: true, mode: "full" }), 2.8)).toEqual({ run: true, pagesWritten: 2 });
  });

  test("countSyncedPagesWritten sums positive finite counts across stages", () => {
    expect(
      countSyncedPagesWritten([
        { name: "code", ran: true, ok: true, duration_ms: 1, summary: "ok", pages_written: 2 },
        { name: "memory", ran: true, ok: true, duration_ms: 1, summary: "ok", pages_written: 3 },
        { name: "brain-sync", ran: true, ok: true, duration_ms: 1, summary: "ok" },
        { name: "other", ran: true, ok: true, duration_ms: 1, summary: "ok", pages_written: -5 },
        { name: "nan", ran: true, ok: true, duration_ms: 1, summary: "ok", pages_written: Number.NaN },
      ]),
    ).toBe(5);
    expect(countSyncedPagesWritten([])).toBe(0);
  });

  test("parseEmbeddedCount reads JSON and text embed outputs", () => {
    expect(parseEmbeddedCount("3 pages embedded\n")).toBe(3);
    expect(parseEmbeddedCount("1 page embedded\n")).toBe(1);
    expect(parseEmbeddedCount("Embedded 2 pages (8 chunks)\n")).toBe(2);
    expect(parseEmbeddedCount("  totals: extracted=0 embedded=4\n")).toBe(4);
    expect(parseEmbeddedCount('{"status":"ok","embedded":5}\n')).toBe(5);
    expect(parseEmbeddedCount('{"embedded_pages":7}\n')).toBe(7);
    expect(parseEmbeddedCount('{"pages_embedded":0}\n')).toBe(0);
    expect(parseEmbeddedCount("done\n")).toBeNull();
    expect(parseEmbeddedCount("{not json}\n")).toBeNull();
  });

  test("classifyEmbedOutcome detects lock contention, confirmation_required, and missing keys without false positives", () => {
    expect(classifyEmbedOutcome("Skipped: another cycle is already running. (locked)\n")).toEqual({ kind: "locked" });
    expect(classifyEmbedOutcome("database is locked, retrying later\n")).toEqual({ kind: "locked" });
    expect(classifyEmbedOutcome('{"status":"confirmation_required"}\n').kind).toBe("warn");
    expect(
      classifyEmbedOutcome('[LLMError] Embedding model "openai:text-embedding-3-large" requires OPENAI_API_KEY.\n'),
    ).toEqual({
      kind: "warn",
      reason: '[LLMError] Embedding model "openai:text-embedding-3-large" requires OPENAI_API_KEY.',
    });
    expect(classifyEmbedOutcome("embed phase failed: provider unavailable\n").kind).toBe("warn");
    expect(classifyEmbedOutcome("Embedded: check-the-lock-first.md\n1 page embedded\n")).toEqual({ kind: "ok" });
    expect(classifyEmbedOutcome("Skipped: 3 pages already fresh\n2 pages embedded\n")).toEqual({ kind: "ok" });
    expect(
      classifyEmbedOutcome("Note: missing VOYAGE_API_KEY (using OpenAI fallback)\n2 pages embedded\n"),
    ).toEqual({ kind: "ok" });
  });

  test("parseCodeSyncChanges parses JSON and text code-sync summaries", () => {
    expect(parseCodeSyncChanges('{"created":1,"updated":2}\n')).toBe(3);
    expect(parseCodeSyncChanges('{"imported":4}\n')).toBe(4);
    expect(parseCodeSyncChanges("0 created, 2 updated\n")).toBe(2);
    expect(parseCodeSyncChanges("0 created, 0 updated\n")).toBe(0);
    expect(parseCodeSyncChanges("3 files synced\n")).toBe(3);
    expect(parseCodeSyncChanges("No changes (up to date)\n")).toBe(0);
    expect(parseCodeSyncChanges("done\n")).toBeNull();
  });

  test("formatStage renders OK, SKIP, and WARN for embed stage", () => {
    expect(formatStage({ name: "embed", ran: true, ok: true, duration_ms: 200, summary: "embedded 2 stale pages (2 synced)" })).toContain(
      "OK    embed        embedded 2 stale pages (2 synced)",
    );
    expect(formatStage({ name: "embed", ran: false, ok: true, duration_ms: 0, summary: "skipped (0 pages written/updated)" })).toContain(
      "SKIP  embed        skipped (0 pages written/updated)",
    );
    expect(
      formatStage({ name: "embed", ran: true, ok: true, warn: true, duration_ms: 100, summary: "gbrain embed --stale --yes exited 1" }),
    ).toContain("WARN  embed        gbrain embed --stale --yes exited 1");
  });

  test("runEmbed short-circuits cleanly on disabled, dry-run, and 0 changes without spawning gbrain", async () => {
    const disabled = await runEmbed(makeArgs({ embed: false }), 2);
    expect(disabled.ran).toBe(false);
    expect(disabled.ok).toBe(true);
    expect(disabled.embed_detail).toEqual({ status: "skipped-disabled", scope: "corpus-wide-stale", pages_written: 2 });

    const dry = await runEmbed(makeArgs({ embed: true, mode: "dry-run" }), 2);
    expect(dry.ran).toBe(false);
    expect(dry.ok).toBe(true);
    expect(dry.summary).toContain("would: gbrain embed --stale --yes");
    expect(dry.embed_detail).toEqual({ status: "dry-run", scope: "corpus-wide-stale", pages_written: 0 });

    const zero = await runEmbed(makeArgs({ embed: true }), 0);
    expect(zero.ran).toBe(false);
    expect(zero.ok).toBe(true);
    expect(zero.summary).toContain("0 pages written/updated");
    expect(zero.embed_detail).toEqual({ status: "skipped-no-changes", scope: "corpus-wide-stale", pages_written: 0 });
  });
});

describe("gstack-gbrain-sync --embed CLI help and dry-run", () => {
  test("--help documents --embed and --no-embed", () => {
    const r = runSyncCli(["--help"]);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("--embed");
    expect(r.stderr).toContain("--no-embed");
    expect(r.stderr).toContain("gbrain embed --stale --yes");
    expect(r.stderr).toContain("GSTACK_SYNC_EMBED_TIMEOUT_MS");
  });

  test("--dry-run --embed prints embed preview without writing state or spawning gbrain", () => {
    const home = mkdtempSync(join(tmpdir(), "gstack-embed-dry-"));
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    try {
      const r = runSyncCli(["--dry-run", "--embed", "--no-code", "--no-brain-sync"], {
        cwd: home,
        env: { HOME: home, GSTACK_HOME: gstackHome, GSTACK_STATE_ROOT: gstackHome, GBRAIN_HOME: "" },
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SKIP  embed        would: gbrain embed --stale --yes");
      expect(existsSync(join(gstackHome, ".gbrain-sync-state.json"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("--dry-run without --embed omits the embed stage for backward compatibility", () => {
    const home = mkdtempSync(join(tmpdir(), "gstack-embed-dry-off-"));
    const gstackHome = join(home, ".gstack");
    mkdirSync(gstackHome, { recursive: true });
    try {
      const r = runSyncCli(["--dry-run", "--no-code", "--no-brain-sync"], {
        cwd: home,
        env: { HOME: home, GSTACK_HOME: gstackHome, GSTACK_STATE_ROOT: gstackHome, GBRAIN_HOME: "" },
      });
      expect(r.status).toBe(0);
      expect(r.stdout).not.toContain("embed");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

interface EmbedSandbox {
  home: string;
  gstackHome: string;
  callsLog: string;
  env: Record<string, string>;
  cleanup: () => void;
}

function makeEmbedSandbox(opts: {
  embedExit?: number;
  embedStdout?: string;
  embedStderr?: string;
  skipGbrainConfig?: boolean;
  withLearning?: boolean;
  withTimeline?: boolean;
  importZeroChanged?: boolean;
  lockSeenFile?: string;
} = {}): EmbedSandbox {
  const home = mkdtempSync(join(tmpdir(), "gstack-embed-sb-"));
  const gstackHome = join(home, ".gstack");
  const bindir = join(home, "bin");
  const callsLog = join(home, "gbrain-calls.log");
  mkdirSync(gstackHome, { recursive: true });
  mkdirSync(bindir, { recursive: true });
  mkdirSync(join(home, ".gbrain"), { recursive: true });

  if (!opts.skipGbrainConfig) {
    writeFileSync(
      join(home, ".gbrain", "config.json"),
      JSON.stringify({ engine: "pglite", database_url: "pglite:///test" }),
    );
  }
  writeFileSync(join(gstackHome, "config.yaml"), "transcript_ingest_mode: off\n");

  const proj = join(gstackHome, "projects", "demo-app");
  mkdirSync(proj, { recursive: true });
  if (opts.withLearning !== false) {
    writeFileSync(
      join(proj, "learnings.jsonl"),
      JSON.stringify({
        ts: "2026-10-01T12:00:00Z",
        skill: "learn",
        type: "pattern",
        key: "demo",
        insight: "Embed newly synced learning pages so vector search finds them immediately.",
        confidence: 9,
      }) + "\n",
    );
  }
  if (opts.withTimeline) {
    writeFileSync(
      join(proj, "timeline.jsonl"),
      JSON.stringify({
        ts: "2026-10-01T12:05:00Z",
        event: "completed",
        skill: "ship",
        branch: "main",
        outcome: "success",
      }) + "\n",
    );
  }

  const embedExit = opts.embedExit ?? 0;
  const embedStdout = opts.embedStdout ?? "1 page embedded\n";
  const embedStderr = opts.embedStderr ?? "";

  const stubScript = [
    `#!${process.execPath}`,
    'const fs = require("fs");',
    'const path = require("path");',
    'const args = process.argv.slice(2);',
    `fs.appendFileSync(${JSON.stringify(callsLog)}, args.join(" ") + "\\n");`,
    'function countMd(dir) {',
    '  let n = 0;',
    '  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {',
    '    const full = path.join(dir, entry.name);',
    '    if (entry.isDirectory()) n += countMd(full);',
    '    else if (entry.name.endsWith(".md")) n++;',
    '  }',
    '  return n;',
    '}',
    'if (args[0] === "--version") { console.log("gbrain 0.60.809.0"); process.exit(0); }',
    'if (args[0] === "--help") { console.log(["Commands:", "  import <dir>   Import markdown directory", "  embed          Embed stale pages"].join(String.fromCharCode(10))); process.exit(0); }',
    'if (args[0] === "doctor") { console.log(JSON.stringify({ ok: true, checks: [] })); process.exit(0); }',
    'if (args[0] === "sources" && args[1] === "list") { console.log(JSON.stringify({ sources: [] })); process.exit(0); }',
    'if (args[0] === "sources") { process.exit(0); }',
    'if (args[0] === "import") {',
    '  const n = countMd(args[1]);',
    opts.importZeroChanged
      ? '  console.log(JSON.stringify({ status: "success", imported: 0, skipped: n, errors: 0, total_files: n }));'
      : '  console.log(JSON.stringify({ status: "success", imported: n, skipped: 0, errors: 0, total_files: n }));',
    '  process.exit(0);',
    '}',
    'if (args[0] === "get") { process.exit(1); }',
    'if (args[0] === "embed") {',
    opts.lockSeenFile
      ? `  fs.writeFileSync(${JSON.stringify(opts.lockSeenFile)}, String(fs.existsSync(${JSON.stringify(join(gstackHome, ".sync-gbrain.lock"))})));`
      : '  // lock observation unused',
    `  if (${JSON.stringify(embedStdout)}) process.stdout.write(${JSON.stringify(embedStdout)});`,
    `  if (${JSON.stringify(embedStderr)}) process.stderr.write(${JSON.stringify(embedStderr)});`,
    `  process.exit(${embedExit});`,
    '}',
    'process.stderr.write("unexpected gbrain " + args.join(" ") + String.fromCharCode(10));',
    'process.exit(1);',
    "",
  ].join("\n");

  writeFileSync(join(bindir, "gbrain"), stubScript);
  chmodSync(join(bindir, "gbrain"), 0o755);

  return {
    home,
    gstackHome,
    callsLog,
    env: {
      HOME: home,
      GSTACK_HOME: gstackHome,
      GSTACK_STATE_ROOT: gstackHome,
      GBRAIN_HOME: "",
      GSTACK_MEMORY_INGEST_SOURCES: "",
      PATH: `${bindir}:${process.env.PATH || ""}`,
    },
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

function readCalls(callsLog: string): string[] {
  if (!existsSync(callsLog)) return [];
  return readFileSync(callsLog, "utf-8").trim().split("\n").filter(Boolean);
}

function readState(gstackHome: string) {
  return JSON.parse(readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8"));
}

describe.skipIf(process.platform === "win32")("gstack-gbrain-sync incremental --embed end-to-end", () => {
  test("without --embed, synced pages do not trigger gbrain embed (backward-compatible)", () => {
    const sb = makeEmbedSandbox({ withLearning: true });
    try {
      const r = runSyncCli(["--incremental", "--no-code", "--no-brain-sync"], { cwd: sb.home, env: sb.env });
      expect(r.status).toBe(0);
      const calls = readCalls(sb.callsLog);
      expect(calls.filter((c) => c.startsWith("embed"))).toEqual([]);
      const state = readState(sb.gstackHome);
      expect(state.last_stages.find((s: { name: string }) => s.name === "embed")).toBeUndefined();
      const mem = state.last_stages.find((s: { name: string }) => s.name === "memory");
      expect(mem.ok).toBe(true);
      expect(mem.pages_written).toBeGreaterThan(0);
    } finally {
      sb.cleanup();
    }
  });

  test("--embed --no-embed disables embedding (last flag wins)", () => {
    const sb = makeEmbedSandbox({ withLearning: true });
    try {
      const r = runSyncCli(["--incremental", "--embed", "--no-embed", "--no-code", "--no-brain-sync"], {
        cwd: sb.home,
        env: sb.env,
      });
      expect(r.status).toBe(0);
      expect(readCalls(sb.callsLog).filter((c) => c.startsWith("embed"))).toEqual([]);
      const state = readState(sb.gstackHome);
      expect(state.last_stages.find((s: { name: string }) => s.name === "embed")).toBeUndefined();
    } finally {
      sb.cleanup();
    }
  });

  test("--embed invokes gbrain embed --stale --yes when >0 pages are imported, and skips on a 0-change rerun", () => {
    const sb = makeEmbedSandbox({
      withLearning: true,
      withTimeline: true,
      embedStdout: "2 pages embedded\n",
    });
    try {
      const r1 = runSyncCli(["--incremental", "--embed", "--no-code", "--no-brain-sync"], {
        cwd: sb.home,
        env: sb.env,
      });
      expect(r1.status).toBe(0);
      expect(r1.stdout).toContain("OK    embed        embedded 2 stale pages");
      const calls1 = readCalls(sb.callsLog);
      expect(calls1.filter((c) => c.startsWith("embed"))).toEqual(["embed --stale --yes"]);

      const state1 = readState(sb.gstackHome);
      const mem1 = state1.last_stages.find((s: { name: string }) => s.name === "memory");
      const emb1 = state1.last_stages.find((s: { name: string }) => s.name === "embed");
      expect(mem1.ok).toBe(true);
      expect(mem1.pages_written).toBeGreaterThanOrEqual(1);
      expect(emb1).toMatchObject({
        name: "embed",
        ran: true,
        ok: true,
        embed_detail: {
          status: "ok",
          pages_written: mem1.pages_written,
          embedded_pages: 2,
        },
      });

      writeFileSync(sb.callsLog, "");
      const r2 = runSyncCli(["--incremental", "--embed", "--no-code", "--no-brain-sync"], {
        cwd: sb.home,
        env: sb.env,
      });
      expect(r2.status).toBe(0);
      expect(r2.stdout).toContain("SKIP  embed        skipped (0 pages written/updated)");
      expect(readCalls(sb.callsLog).filter((c) => c.startsWith("embed"))).toEqual([]);

      const state2 = readState(sb.gstackHome);
      const emb2 = state2.last_stages.find((s: { name: string }) => s.name === "embed");
      expect(emb2).toMatchObject({
        name: "embed",
        ran: false,
        ok: true,
        embed_detail: {
          status: "skipped-no-changes",
          pages_written: 0,
        },
      });
    } finally {
      sb.cleanup();
    }
  });

  test("--embed surfaces non-zero embed exit as fail-soft WARN without losing synced pages", () => {
    const sb = makeEmbedSandbox({
      withLearning: true,
      embedExit: 1,
      embedStdout: "",
      embedStderr: 'Error: Embedding model "openai:text-embedding-3-large" requires OPENAI_API_KEY.\n',
    });
    try {
      const r = runSyncCli(["--incremental", "--embed", "--no-code", "--no-brain-sync"], {
        cwd: sb.home,
        env: sb.env,
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("OK    memory");
      expect(r.stdout).toContain("WARN  embed");
      expect(r.stdout).toContain("exited 1");
      expect(r.stdout).toContain("OPENAI_API_KEY");
      expect(r.stdout).toContain("synced pages preserved");

      const state = readState(sb.gstackHome);
      const mem = state.last_stages.find((s: { name: string }) => s.name === "memory");
      const emb = state.last_stages.find((s: { name: string }) => s.name === "embed");
      expect(mem.ok).toBe(true);
      expect(mem.pages_written).toBeGreaterThan(0);
      expect(emb).toMatchObject({
        name: "embed",
        ran: true,
        ok: true,
        warn: true,
        embed_detail: {
          status: "failed",
          exit_code: 1,
          pages_written: mem.pages_written,
        },
      });
      expect(emb.embed_detail.reason).toContain("OPENAI_API_KEY");

      const ingestStatePath = join(sb.gstackHome, ".transcript-ingest-state.json");
      expect(existsSync(ingestStatePath)).toBe(true);
      const ingestState = JSON.parse(readFileSync(ingestStatePath, "utf-8"));
      expect(Object.keys(ingestState.sessions || {}).length).toBeGreaterThan(0);
    } finally {
      sb.cleanup();
    }
  });

  test("--embed surfaces exit-0 missing API key output as fail-soft WARN", () => {
    const sb = makeEmbedSandbox({
      withLearning: true,
      embedExit: 0,
      embedStdout: "embed phase failed: Embedding model requires VOYAGE_API_KEY\n",
    });
    try {
      const r = runSyncCli(["--incremental", "--embed", "--no-code", "--no-brain-sync"], {
        cwd: sb.home,
        env: sb.env,
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("WARN  embed");
      expect(r.stdout).toContain("VOYAGE_API_KEY");
      const state = readState(sb.gstackHome);
      const emb = state.last_stages.find((s: { name: string }) => s.name === "embed");
      expect(emb).toMatchObject({
        name: "embed",
        ran: true,
        ok: true,
        warn: true,
        embed_detail: { status: "warn", embedded_pages: 0 },
      });
    } finally {
      sb.cleanup();
    }
  });

  test("--embed reports SKIP cleanly on lock contention", () => {
    const sb = makeEmbedSandbox({
      withLearning: true,
      embedExit: 0,
      embedStdout: "Skipped: another cycle is already running. (locked)\n",
    });
    try {
      const r = runSyncCli(["--incremental", "--embed", "--no-code", "--no-brain-sync"], {
        cwd: sb.home,
        env: sb.env,
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SKIP  embed");
      const state = readState(sb.gstackHome);
      const emb = state.last_stages.find((s: { name: string }) => s.name === "embed");
      expect(emb).toMatchObject({
        name: "embed",
        ran: false,
        ok: true,
        embed_detail: { status: "skipped-locked", reason: "locked" },
      });
    } finally {
      sb.cleanup();
    }
  });

  test("--embed runs lock-free (sync lock released before gbrain embed starts) and writes an egress receipt", () => {
    const lockSeenHolder = mkdtempSync(join(tmpdir(), "gstack-embed-lockseen-"));
    const lockSeenFile = join(lockSeenHolder, "lock-seen.txt");
    const sb = makeEmbedSandbox({ withLearning: true, lockSeenFile, embedStdout: "1 page embedded\n" });
    try {
      const r = runSyncCli(["--incremental", "--embed", "--no-code", "--no-brain-sync"], {
        cwd: sb.home,
        env: sb.env,
      });
      expect(r.status).toBe(0);
      expect(existsSync(lockSeenFile)).toBe(true);
      expect(readFileSync(lockSeenFile, "utf-8").trim()).toBe("false");
      const ledgerPath = join(sb.gstackHome, "security", "egress.jsonl");
      expect(existsSync(ledgerPath)).toBe(true);
      const ledger = readFileSync(ledgerPath, "utf-8");
      expect(ledger).toContain("gbrain-embed");
    } finally {
      sb.cleanup();
      rmSync(lockSeenHolder, { recursive: true, force: true });
    }
  });

  test("runEmbed fails closed on unwritable egress ledger without spawning gbrain embed", async () => {
    const sb = makeEmbedSandbox({ withLearning: false });
    // Put a regular file at security/ so mkdirSync(security/) throws EEXIST/ENOTDIR.
    writeFileSync(join(sb.gstackHome, "security"), "not-a-directory");
    const hadStateRoot = "GSTACK_STATE_ROOT" in process.env;
    try {
      await withRestoredEnv(
        {
          HOME: sb.home,
          GSTACK_HOME: sb.gstackHome,
          GSTACK_STATE_ROOT: sb.gstackHome,
          GBRAIN_HOME: "",
          PATH: sb.env.PATH,
        },
        async () => {
          const stage = await runEmbed(makeArgs({ embed: true, quiet: true }), 2, { env: { ...process.env } });
          expect(stage).toMatchObject({
            name: "embed",
            ran: true,
            ok: true,
            warn: true,
            embed_detail: { status: "failed", scope: "corpus-wide-stale", pages_written: 2, exit_code: null },
          });
          expect(stage.embed_detail?.reason).toContain("EGRESS_RECEIPT_FAILED");
          expect(readCalls(sb.callsLog).filter((c) => c.startsWith("embed"))).toEqual([]);
        },
      );
      if (!hadStateRoot) {
        expect(process.env.GSTACK_STATE_ROOT).toBeUndefined();
      }
    } finally {
      sb.cleanup();
    }
  });

  test("--embed skips when gbrain import reports 0 imported (all staged pages unchanged)", () => {
    const sb = makeEmbedSandbox({ withLearning: true, importZeroChanged: true });
    try {
      const r = runSyncCli(["--incremental", "--embed", "--no-code", "--no-brain-sync"], {
        cwd: sb.home,
        env: sb.env,
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SKIP  embed        skipped (0 pages written/updated)");
      expect(readCalls(sb.callsLog).filter((c) => c.startsWith("embed"))).toEqual([]);
    } finally {
      sb.cleanup();
    }
  });

  test("runEmbed fails soft with WARN on timeout even when the child ignores SIGTERM", async () => {
    const sb = makeEmbedSandbox({ withLearning: false });
    const slowBin = join(sb.home, "slow-bin");
    mkdirSync(slowBin, { recursive: true });
    writeFileSync(
      join(slowBin, "gbrain"),
      [
        `#!${process.execPath}`,
        'const args = process.argv.slice(2);',
        'if (args[0] === "--version") { console.log("gbrain 0.60.809.0"); process.exit(0); }',
        'if (args[0] === "sources") { console.log(JSON.stringify({ sources: [] })); process.exit(0); }',
        'if (args[0] === "embed") { process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); }',
      ].join("\n") + "\n",
    );
    chmodSync(join(slowBin, "gbrain"), 0o755);
    const prevPath = process.env.PATH || "";
    try {
      await withRestoredEnv(
        {
          HOME: sb.home,
          GSTACK_HOME: sb.gstackHome,
          GSTACK_STATE_ROOT: sb.gstackHome,
          GBRAIN_HOME: "",
          PATH: `${slowBin}:${prevPath}`,
        },
        async () => {
          const t0 = Date.now();
          const stage = await runEmbed(makeArgs({ embed: true, quiet: true }), 2, {
            timeoutMs: 120,
            killGraceMs: 100,
            env: { ...process.env },
          });
          // gstack-timing-ok: verifies bounded SIGKILL grace beats the 3s hang threshold
          expect(Date.now() - t0).toBeLessThan(3_000);
          expect(stage).toMatchObject({
            name: "embed",
            ran: true,
            ok: true,
            warn: true,
            embed_detail: {
              status: "failed",
              scope: "corpus-wide-stale",
              pages_written: 2,
              exit_code: null,
              reason: "timeout",
            },
          });
          expect(stage.summary).toContain("timed out");
          expect(stage.summary).toContain("synced pages preserved");
        },
      );
    } finally {
      sb.cleanup();
    }
  });

  test("--embed skips cleanly when local gbrain engine is unavailable", () => {
    const sb = makeEmbedSandbox({ withLearning: true, skipGbrainConfig: true });
    try {
      const r = runSyncCli(["--incremental", "--embed", "--no-code", "--no-brain-sync"], {
        cwd: sb.home,
        env: sb.env,
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SKIP  memory");
      expect(r.stdout).toContain("SKIP  embed");
      expect(readCalls(sb.callsLog).filter((c) => c.startsWith("embed"))).toEqual([]);
    } finally {
      sb.cleanup();
    }
  });

  test("--code-only --embed runs on fresh code registration and skips on unchanged rerun", () => {
    const home = mkdtempSync(join(tmpdir(), "gstack-embed-code-"));
    const gstackHome = join(home, ".gstack");
    const repo = join(home, "demo-repo");
    const bindir = join(home, "bin");
    const callsLog = join(home, "calls.log");
    const stateMarker = join(home, "registered.flag");
    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(repo, { recursive: true });
    mkdirSync(bindir, { recursive: true });
    mkdirSync(join(home, ".gbrain"), { recursive: true });
    writeFileSync(
      join(home, ".gbrain", "config.json"),
      JSON.stringify({ engine: "pglite", database_url: "pglite:///test" }),
    );
    spawnSync("git", ["init", "--quiet", "-b", "main"], { cwd: repo, timeout: 30_000 });
    writeFileSync(join(repo, "index.ts"), "export const answer = 42;\n");

    const gbrainStub = [
      `#!${process.execPath}`,
      'const fs = require("fs");',
      'const args = process.argv.slice(2);',
      `fs.appendFileSync(${JSON.stringify(callsLog)}, args.join(" ") + "\\n");`,
      'if (args[0] === "--version") { console.log("gbrain 0.60.809.0"); process.exit(0); }',
      'if (args[0] === "sources" && args[1] === "list") {',
      `  const registered = fs.existsSync(${JSON.stringify(stateMarker)});`,
      '  const sources = registered',
      `    ? [{ id: fs.readFileSync(${JSON.stringify(stateMarker)}, "utf8").trim(), local_path: ${JSON.stringify(repo)}, page_count: 5, strategy: "code", federated: true }]`,
      '    : [];',
      '  console.log(JSON.stringify({ sources }));',
      '  process.exit(0);',
      '}',
      'if (args[0] === "sources" && args[1] === "add") {',
      `  fs.writeFileSync(${JSON.stringify(stateMarker)}, args[2]);`,
      '  process.exit(0);',
      '}',
      'if (args[0] === "sources" && (args[1] === "set-strategy" || args[1] === "attach")) { process.exit(0); }',
      'if (args[0] === "sync") { if (process.env.GSTACK_TEST_SYNC_OUT) console.log(process.env.GSTACK_TEST_SYNC_OUT); process.exit(0); }',
      'if (args[0] === "embed") { console.log("5 pages embedded"); process.exit(0); }',
      'process.exit(0);',
      "",
    ].join("\n");
    writeFileSync(join(bindir, "gbrain"), gbrainStub);
    chmodSync(join(bindir, "gbrain"), 0o755);
    writeFileSync(join(bindir, "pgrep"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bindir, "pgrep"), 0o755);

    const env = {
      HOME: home,
      GSTACK_HOME: gstackHome,
      GSTACK_STATE_ROOT: gstackHome,
      GBRAIN_HOME: "",
      PATH: `${bindir}:${process.env.PATH || ""}`,
    };

    try {
      const r1 = runSyncCli(["--code-only", "--embed", "--no-dream"], { cwd: repo, env });
      expect(r1.status).toBe(0);
      expect(readCalls(callsLog).filter((c) => c.startsWith("embed"))).toEqual(["embed --stale --yes"]);
      const state1 = readState(gstackHome);
      expect(state1.last_stages.find((s: { name: string }) => s.name === "embed")?.embed_detail).toMatchObject({
        status: "ok",
        pages_written: 5,
        embedded_pages: 5,
      });

      writeFileSync(callsLog, "");
      const r2 = runSyncCli(["--code-only", "--embed", "--no-dream"], { cwd: repo, env });
      expect(r2.status).toBe(0);
      expect(readCalls(callsLog).filter((c) => c.startsWith("embed"))).toEqual([]);
      const state2 = readState(gstackHome);
      expect(state2.last_stages.find((s: { name: string }) => s.name === "embed")?.embed_detail).toMatchObject({
        status: "skipped-no-changes",
        pages_written: 0,
      });

      writeFileSync(callsLog, "");
      const r3 = runSyncCli(["--code-only", "--embed", "--no-dream"], {
        cwd: repo,
        env: { ...env, GSTACK_TEST_SYNC_OUT: "0 created, 2 updated" },
      });
      expect(r3.status).toBe(0);
      expect(readCalls(callsLog).filter((c) => c.startsWith("embed"))).toEqual(["embed --stale --yes"]);
      const state3 = readState(gstackHome);
      expect(state3.last_stages.find((s: { name: string }) => s.name === "embed")?.embed_detail).toMatchObject({
        status: "ok",
        scope: "corpus-wide-stale",
        pages_written: 2,
        embedded_pages: 5,
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("sanitizeEmbedReason redacts credentials in URLs, headers, query params, and secret spans", () => {
    const fakeKey = ["sk", "proj", "AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPpQqRrSsTt"].join("-");
    const raw =
      "Error: POST https://svc:pw123" + "@" + "embed.example.test/v1?api_key=demo9876 failed " +
      "Authorization: Bearer topSecretVal x-api-key=headerSecret token=" +
      fakeKey;
    const clean = sanitizeEmbedReason(raw);
    expect(clean).not.toContain("svc:pw123");
    expect(clean).not.toContain("demo9876");
    expect(clean).not.toContain("topSecretVal");
    expect(clean).not.toContain("headerSecret");
    expect(clean).not.toContain(fakeKey);
    expect(clean).toContain("[REDACTED]");
  });

  test("runEmbed redacts provider credentials in persisted reason and records corpus-wide scope in receipt", async () => {
    const sb = makeEmbedSandbox({ withLearning: false });
    const fakeTok = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
    const errBin = join(sb.home, "err-bin");
    mkdirSync(errBin, { recursive: true });
    writeFileSync(
      join(errBin, "gbrain"),
      [
        `#!${process.execPath}`,
        'const args = process.argv.slice(2);',
        'if (args[0] === "--version") { console.log("gbrain 0.60.809.0"); process.exit(0); }',
        'if (args[0] === "sources") { console.log(JSON.stringify({ sources: [] })); process.exit(0); }',
        `if (args[0] === "embed") { console.error("Error: https://u:pass99" + "@" + "api.example.test/embed?api_key=leak42 Bearer " + ${JSON.stringify(fakeTok)}); process.exit(1); }`,
      ].join("\n") + "\n",
    );
    chmodSync(join(errBin, "gbrain"), 0o755);
    const prevPath = process.env.PATH || "";
    try {
      await withRestoredEnv(
        {
          HOME: sb.home,
          GSTACK_HOME: sb.gstackHome,
          GSTACK_STATE_ROOT: sb.gstackHome,
          GBRAIN_HOME: "",
          PATH: `${errBin}:${prevPath}`,
        },
        async () => {
          const stage = await runEmbed(makeArgs({ embed: true, quiet: true }), 3, { env: { ...process.env } });
          expect(stage.embed_detail).toMatchObject({
            status: "failed",
            scope: "corpus-wide-stale",
            pages_written: 3,
            exit_code: 1,
          });
          expect(stage.embed_detail?.reason).not.toContain("pass99");
          expect(stage.embed_detail?.reason).not.toContain("leak42");
          expect(stage.embed_detail?.reason).not.toContain(fakeTok);
          expect(stage.embed_detail?.reason).toContain("[REDACTED]");

          const ledgerPath = join(sb.gstackHome, "security", "egress.jsonl");
          expect(existsSync(ledgerPath)).toBe(true);
          const receiptLine = readFileSync(ledgerPath, "utf8").trim().split("\n").pop() || "";
          expect(receiptLine).toContain("scope=corpus-wide");
          expect(receiptLine).toContain("trigger_pages_written=3");
        },
      );
    } finally {
      sb.cleanup();
    }
  });

  test("--help documents corpus-wide scope of --embed", () => {
    const r = runSyncCli(["--help"]);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("--embed");
    expect(r.stderr).toContain("corpus-wide");
    expect(r.stderr).toContain("--sources");
  });

  test("computeNetImported keeps imported and requeued populations distinct per batch", () => {
    // 1 newly imported + 2 unchanged in one batch; 1 unchanged page requeued -> 1 survives (not 0).
    expect(
      computeNetImported(
        [{ imported: 1, paths: new Set(["/a.md", "/b.md", "/c.md"]) }],
        new Set(["/b.md"]),
      ),
    ).toBe(1);
    // Single imported page fails landing -> 0 survives.
    expect(
      computeNetImported(
        [{ imported: 1, paths: new Set(["/a.md"]) }],
        new Set(["/a.md"]),
      ),
    ).toBe(0);
    // Batch A's sole imported page fails landing while Batch B has 2 unchanged pages -> 0 total.
    expect(
      computeNetImported(
        [
          { imported: 1, paths: new Set(["/a.md"]) },
          { imported: 0, paths: new Set(["/b.md", "/c.md"]) },
        ],
        new Set(["/a.md"]),
      ),
    ).toBe(0);
    // Multi-batch partial requeue sums per-batch bounds cleanly.
    expect(
      computeNetImported(
        [
          { imported: 2, paths: new Set(["/a1.md", "/a2.md"]) },
          { imported: 1, paths: new Set(["/b1.md", "/b2.md", "/b3.md"]) },
        ],
        new Set(["/a1.md", "/b2.md"]),
      ),
    ).toBe(2);
  });
});
