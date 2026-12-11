/**
 * Unit and integration tests for Gemini CLI ~/.gemini/tmp transcript ingest:
 * discovery (JSONL + legacy single-JSON + subagent sessions), HOME/env root
 * overrides, cwd attribution via .project_root and projects.json, new@ cutoff
 * boundaries, incremental multi-sync ingestion, malformed inputs, symlink /
 * path-traversal containment, and secret-scan / tool-output redaction parity.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { installFakeBrain } from "./helpers/fake-gbrain-brain";
import {
  resolveGeminiProjectCwd,
  readContainedGeminiFile,
  resolveGeminiChatAncestry,
  walkGeminiSessionFiles,
  geminiTranscriptPrefix,
  parseGeminiTranscript,
} from "../lib/memory-ingest-gemini";

const ROOT = join(import.meta.dir, "..");
const INGEST = join(ROOT, "bin", "gstack-memory-ingest.ts");
const isoSec = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

interface FakeBrainState {
  sources: Record<string, { federated?: boolean }>;
  pages: Record<string, Record<string, { body?: string; gstack_content_sha256?: string }>>;
}

interface GeminiFixtureBox {
  home: string;
  gstackHome: string;
  binDir: string;
  brainFile: string;
  env: Record<string, string>;
  repo: (slug: string) => string;
  writeGeminiJsonl: (
    projectId: string,
    filename: string,
    lines: Array<Record<string, unknown> | string>,
    opts?: {
      geminiRoot?: string;
      projectRoot?: string;
      subagentParent?: string;
      mtimeMs?: number;
    },
  ) => string;
  writeGeminiLegacyJson: (
    projectId: string,
    filename: string,
    doc: unknown,
    opts?: { geminiRoot?: string; projectRoot?: string; mtimeMs?: number },
  ) => string;
  importedPages: () => Array<{ sourceId: string; slug: string; body: string }>;
  run: (args: string[], extraEnv?: Record<string, string>) => { status: number; stdout: string; stderr: string };
  cleanup: () => void;
}

function makeBox(configYaml = "transcript_ingest_mode: recent\n"): GeminiFixtureBox {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "gstack-gemini-tx-")));
  const gstackHome = join(home, ".gstack");
  mkdirSync(gstackHome, { recursive: true });
  writeFileSync(join(gstackHome, "config.yaml"), configYaml, "utf-8");

  const brain = installFakeBrain(home);
  const stageCopyDir = join(home, "copied-stage");
  mkdirSync(stageCopyDir, { recursive: true });

  const baseEnv: Record<string, string> = {
    HOME: home,
    GSTACK_HOME: gstackHome,
    GBRAIN_HOME: "",
    GSTACK_MEMORY_INGEST_SOURCES: "",
    CLAUDE_CONFIG_DIR: "",
    CODEX_HOME: "",
    GEMINI_CLI_HOME: "",
    GEMINI_CONFIG_DIR: "",
    FAKE_COPY_STAGE: stageCopyDir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    PATH: `${brain.binDir}:${process.env.PATH || ""}`,
  };

  const importedPages = (): Array<{ sourceId: string; slug: string; body: string }> => {
    if (!existsSync(brain.brainFile)) return [];
    const data = JSON.parse(readFileSync(brain.brainFile, "utf-8")) as FakeBrainState;
    const out: Array<{ sourceId: string; slug: string; body: string }> = [];
    for (const [sourceId, bucket] of Object.entries(data.pages ?? {})) {
      for (const [slug, rec] of Object.entries(bucket ?? {})) {
        const stagedPath = join(stageCopyDir, `${slug}.md`);
        const body = existsSync(stagedPath) ? readFileSync(stagedPath, "utf-8") : rec.body ?? "";
        out.push({ sourceId, slug, body });
      }
    }
    return out;
  };

  return {
    home,
    gstackHome,
    binDir: brain.binDir,
    brainFile: brain.brainFile,
    env: baseEnv,
    repo: (slug: string) => {
      const dir = join(home, "work", slug.replace("/", "-"));
      mkdirSync(dir, { recursive: true });
      spawnSync("git", ["-C", dir, "init", "-q"], { timeout: 30_000 });
      spawnSync("git", ["-C", dir, "remote", "add", "origin", `https://github.com/${slug}.git`], {
        timeout: 30_000,
      });
      return dir;
    },
    writeGeminiJsonl: (projectId, filename, lines, opts = {}) => {
      const geminiRoot = opts.geminiRoot ?? join(home, ".gemini");
      const projectDir = join(geminiRoot, "tmp", projectId);
      const chatsDir = opts.subagentParent
        ? join(projectDir, "chats", opts.subagentParent)
        : join(projectDir, "chats");
      mkdirSync(chatsDir, { recursive: true });
      if (opts.projectRoot !== undefined) {
        writeFileSync(join(projectDir, ".project_root"), opts.projectRoot + "\n", "utf-8");
      }
      const filePath = join(chatsDir, filename);
      const body =
        lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n";
      writeFileSync(filePath, body, "utf-8");
      if (opts.mtimeMs !== undefined) {
        utimesSync(filePath, new Date(opts.mtimeMs), new Date(opts.mtimeMs));
      }
      return filePath;
    },
    writeGeminiLegacyJson: (projectId, filename, doc, opts = {}) => {
      const geminiRoot = opts.geminiRoot ?? join(home, ".gemini");
      const projectDir = join(geminiRoot, "tmp", projectId);
      const chatsDir = join(projectDir, "chats");
      mkdirSync(chatsDir, { recursive: true });
      if (opts.projectRoot !== undefined) {
        writeFileSync(join(projectDir, ".project_root"), opts.projectRoot + "\n", "utf-8");
      }
      const filePath = join(chatsDir, filename);
      const body = typeof doc === "string" ? doc : JSON.stringify(doc, null, 2);
      writeFileSync(filePath, body, "utf-8");
      if (opts.mtimeMs !== undefined) {
        utimesSync(filePath, new Date(opts.mtimeMs), new Date(opts.mtimeMs));
      }
      return filePath;
    },
    importedPages,
    run: (args, extraEnv = {}) => {
      const r = spawnSync("bun", [INGEST, ...args], {
        encoding: "utf-8",
        timeout: 60_000,
        cwd: home,
        env: { ...process.env, ...baseEnv, ...extraEnv },
      });
      return { status: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || "" };
    },
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

function installFakeGitleaks(home: string, marker: string): string {
  const dir = join(home, "fake-gitleaks");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "gitleaks"),
    `#!${process.execPath}
const fs = require("fs");
const args = process.argv.slice(2);
if (args[0] === "version") { console.log("8.30.1"); process.exit(0); }
const srcIdx = args.indexOf("--source");
const repIdx = args.indexOf("--report-path");
const src = srcIdx >= 0 ? args[srcIdx + 1] : "";
const rep = repIdx >= 0 ? args[repIdx + 1] : "";
const text = src && fs.existsSync(src) ? fs.readFileSync(src, "utf-8") : "";
if (text.includes(${JSON.stringify(marker)})) {
  if (rep) fs.writeFileSync(rep, JSON.stringify([{ RuleID: "synthetic-token", Description: "Synthetic secret", StartLine: 1, Secret: "REDACTED", Match: "REDACTED" }]));
  process.exit(0);
}
if (rep) fs.writeFileSync(rep, "[]");
process.exit(0);
`,
    "utf-8",
  );
  chmodSync(join(dir, "gitleaks"), 0o755);
  return dir;
}

describe("Gemini CLI transcript parser and root resolution (cross-platform)", () => {
  test("geminiConfigRoot respects GEMINI_CONFIG_DIR, GEMINI_CLI_HOME, HOME, and blank fallbacks", async () => {
    const { geminiConfigRoot } = await import("../bin/gstack-memory-ingest");
    expect(geminiConfigRoot({ GEMINI_CONFIG_DIR: " /srv/gemini-cfg " })).toBe("/srv/gemini-cfg");
    expect(geminiConfigRoot({ GEMINI_CLI_HOME: " /srv/gemini-home " })).toBe(
      join("/srv/gemini-home", ".gemini"),
    );
    expect(
      geminiConfigRoot({ GEMINI_CONFIG_DIR: "/srv/explicit", GEMINI_CLI_HOME: "/srv/ignored" }),
    ).toBe("/srv/explicit");
    expect(geminiConfigRoot({ HOME: "/custom/home" })).toBe(join("/custom/home", ".gemini"));
    for (const blank of [undefined, "", "   ", "\t\n"]) {
      expect(
        geminiConfigRoot({ GEMINI_CONFIG_DIR: blank, GEMINI_CLI_HOME: blank, HOME: blank }),
      ).toBe(join(homedir(), ".gemini"));
    }
  });

  test("parseTranscriptJsonl parses Gemini CLI JSONL with $set, $patch, $rewindTo, multipart content, and collapsed toolCalls", async () => {
    const { parseTranscriptJsonl } = await import("../bin/gstack-memory-ingest");
    const dir = mkdtempSync(join(tmpdir(), "gstack-gemini-parse-"));
    try {
      const chatsDir = join(dir, ".gemini", "tmp", "demo-app", "chats");
      mkdirSync(chatsDir, { recursive: true });
      writeFileSync(join(dir, ".gemini", "tmp", "demo-app", ".project_root"), "/workspace/demo-app\n");
      const file = join(chatsDir, "session-2026-12-08T21-00-abcd1234.jsonl");
      const lines = [
        {
          sessionId: "abcd1234-5678-9012-3456-789012345678",
          projectHash: "deadbeef",
          startTime: "2026-12-08T21:00:00.123Z",
          lastUpdated: "2026-12-08T21:01:00.000Z",
          kind: "main",
        },
        {
          id: "m1",
          timestamp: "2026-12-08T21:00:01.000Z",
          type: "user",
          content: [{ text: "Fix the memory leak in worker.ts" }],
        },
        {
          id: "m2",
          timestamp: "2026-12-08T21:00:10.000Z",
          type: "gemini",
          content: [
            { thought: true, text: "INTERNAL_THOUGHT_MUST_NOT_LEAK" },
            { text: "Checking worker.ts now." },
          ],
          thoughts: [{ subject: "plan", description: "SECRET_THOUGHT_DESC" }],
          toolCalls: [
            {
              id: "tc1",
              name: "read_file",
              args: { path: "worker.ts", apiKey: "TOOL_ARG_SECRET_123" },
              result: [{ text: "TOOL_RESULT_SECRET_456" }],
              status: "success",
              timestamp: "2026-12-08T21:00:11.000Z",
            },
          ],
          model: "gemini-4-neon",
        },
        {
          id: "m3",
          timestamp: "2026-12-08T21:00:20.000Z",
          type: "user",
          content: "Abandoned turn to be rewound",
        },
        { $rewindTo: "m3" },
        {
          id: "m4",
          timestamp: "2026-12-08T21:00:30.000Z",
          type: "gemini",
          content: "Draft answer",
        },
        {
          $patch: {
            id: "m4",
            content: "Patched final answer: released timer handle.",
          },
        },
        { $set: { lastUpdated: "2026-12-08T21:05:00.000Z" } },
      ];
      writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf-8");

      const parsed = parseTranscriptJsonl(file);
      expect(parsed).not.toBeNull();
      expect(parsed!.agent).toBe("gemini-cli");
      expect(parsed!.session_id).toBe("abcd1234-5678-9012-3456-789012345678");
      expect(parsed!.cwd).toBe("/workspace/demo-app");
      expect(parsed!.start_time).toBe("2026-12-08T21:00:00.123Z");
      expect(parsed!.end_time).toBe("2026-12-08T21:05:00.000Z");
      expect(parsed!.message_count).toBe(3);
      expect(parsed!.tool_calls).toBe(1);
      expect(parsed!.partial).toBe(false);
      expect(parsed!.body).toContain("## User\n\nFix the memory leak in worker.ts");
      expect(parsed!.body).toContain("## Assistant\n\nChecking worker.ts now.");
      expect(parsed!.body).toContain("### Tool call: read_file");
      expect(parsed!.body).toContain("Patched final answer: released timer handle.");
      // Rewound turn, thoughts, and tool call args/results must NOT leak into rendered body.
      expect(parsed!.body).not.toContain("Abandoned turn to be rewound");
      expect(parsed!.body).not.toContain("INTERNAL_THOUGHT_MUST_NOT_LEAK");
      expect(parsed!.body).not.toContain("SECRET_THOUGHT_DESC");
      expect(parsed!.body).not.toContain("TOOL_ARG_SECRET_123");
      expect(parsed!.body).not.toContain("TOOL_RESULT_SECRET_456");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parseTranscriptJsonl handles legacy pretty-printed Gemini .json, missing startTime fallback, and truncated .jsonl partial flag", async () => {
    const { parseTranscriptJsonl, transcriptPrefix } = await import("../bin/gstack-memory-ingest");
    const dir = mkdtempSync(join(tmpdir(), "gstack-gemini-legacy-"));
    try {
      const chatsDir = join(dir, ".gemini", "tmp", "legacy-proj", "chats");
      mkdirSync(chatsDir, { recursive: true });
      writeFileSync(join(dir, ".gemini", "tmp", "legacy-proj", ".project_root"), "/workspace/legacy\n");

      const legacyFile = join(chatsDir, "session-2026-01-15T10-30-leg01234.json");
      writeFileSync(
        legacyFile,
        JSON.stringify(
          {
            sessionId: "leg01234-aaaa-bbbb-cccc-ddddeeeeffff",
            projectHash: "abc123",
            startTime: "2026-01-15T10:30:00.000Z",
            lastUpdated: "2026-01-15T10:40:00.000Z",
            messages: [
              { id: "1", timestamp: "2026-01-15T10:30:05.000Z", type: "user", content: "Hello legacy" },
              { id: "2", timestamp: "2026-01-15T10:30:09.000Z", type: "gemini", content: "Hi back" },
            ],
          },
          null,
          2,
        ),
        "utf-8",
      );

      const prefix = transcriptPrefix(legacyFile);
      expect(prefix.cwd).toBe("/workspace/legacy");
      expect(prefix.startedAt).toBe("2026-01-15T10:30:00.000Z");

      const parsed = parseTranscriptJsonl(legacyFile);
      expect(parsed).not.toBeNull();
      expect(parsed!.agent).toBe("gemini-cli");
      expect(parsed!.session_id).toBe("leg01234-aaaa-bbbb-cccc-ddddeeeeffff");
      expect(parsed!.message_count).toBe(2);
      expect(parsed!.body).toContain("Hello legacy");
      expect(parsed!.body).toContain("Hi back");

      // Missing startTime on metadata falls back to first message timestamp in BOTH prefix and full parse.
      const fallbackFile = join(chatsDir, "session-fallback-ts.jsonl");
      writeFileSync(
        fallbackFile,
        JSON.stringify({ sessionId: "fall0001-aaaa-bbbb-cccc-ddddeeeeffff", projectHash: "abc", kind: "main" }) +
          "\n" +
          JSON.stringify({ id: "u1", timestamp: "2026-12-08T21:15:00.000Z", type: "user", content: "hi" }) +
          "\n",
        "utf-8",
      );
      expect(transcriptPrefix(fallbackFile).startedAt).toBe("2026-12-08T21:15:00.000Z");
      expect(parseTranscriptJsonl(fallbackFile)?.start_time).toBe("2026-12-08T21:15:00.000Z");

      // Truncated trailing JSONL line marks partial=true while preserving prior lines.
      const partialFile = join(chatsDir, "session-2026-12-08T21-10-part1234.jsonl");
      writeFileSync(
        partialFile,
        JSON.stringify({
          sessionId: "part1234-0000-1111-2222-333344445555",
          startTime: "2026-12-08T21:10:00.000Z",
        }) +
          "\n" +
          JSON.stringify({ id: "u1", timestamp: "2026-12-08T21:10:01.000Z", type: "user", content: "Hi" }) +
          "\n" +
          '{"id":"g1","type":"gemini","content":"trunca',
        "utf-8",
      );
      const partialParsed = parseTranscriptJsonl(partialFile);
      expect(partialParsed).not.toBeNull();
      expect(partialParsed!.partial).toBe(true);
      expect(partialParsed!.message_count).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("negative controls: malformed JSON, unrelated JSON, relative .project_root, path-traversal sessionId, and Claude Code sessionId non-collision", async () => {
    const { parseTranscriptJsonl, transcriptPrefix, buildTranscriptPage } = await import(
      "../bin/gstack-memory-ingest"
    );
    const dir = mkdtempSync(join(tmpdir(), "gstack-gemini-neg-"));
    try {
      const chatsDir = join(dir, ".gemini", "tmp", "neg-proj", "chats");
      mkdirSync(chatsDir, { recursive: true });
      // Relative traversal in .project_root must be rejected (cwd stays empty).
      writeFileSync(join(dir, ".gemini", "tmp", "neg-proj", ".project_root"), "../../etc/passwd\n");

      // Malformed .json
      const badJson = join(chatsDir, "session-bad.json");
      writeFileSync(badJson, "{ not valid json", "utf-8");
      expect(parseTranscriptJsonl(badJson)).toBeNull();
      expect(transcriptPrefix(badJson)).toEqual({ cwd: "", startedAt: "" });

      // Unrelated .json object
      const unrelatedJson = join(chatsDir, "other.json");
      writeFileSync(unrelatedJson, JSON.stringify({ hello: "world" }), "utf-8");
      expect(parseTranscriptJsonl(unrelatedJson)).toBeNull();
      expect(transcriptPrefix(unrelatedJson)).toEqual({ cwd: "", startedAt: "" });

      // All-corrupt .jsonl
      const badJsonl = join(chatsDir, "session-bad.jsonl");
      writeFileSync(badJsonl, "not-json\n{broken\n", "utf-8");
      expect(parseTranscriptJsonl(badJsonl)).toBeNull();
      expect(transcriptPrefix(badJsonl)).toEqual({ cwd: "", startedAt: "" });

      // Poisoned sessionId with path traversal + newline frontmatter injection; relative .project_root rejected
      const poisoned = join(chatsDir, "session-poison.jsonl");
      writeFileSync(
        poisoned,
        JSON.stringify({
          sessionId: "../../../../etc/passwd\nagent: evil",
          startTime: "2026-12-08T21:00:00.000Z",
        }) +
          "\n" +
          JSON.stringify({ id: "u1", timestamp: "2026-12-08T21:00:01.000Z", type: "user", content: "hi" }) +
          "\n",
        "utf-8",
      );
      const parsedPoison = parseTranscriptJsonl(poisoned)!;
      expect(parsedPoison).not.toBeNull();
      expect(parsedPoison.cwd).toBe("");
      expect(parsedPoison.session_id).not.toContain("..");
      expect(parsedPoison.session_id).not.toContain("/");
      expect(parsedPoison.session_id).not.toContain("\n");
      const page = buildTranscriptPage(poisoned, parsedPoison);
      expect(page.slug).toMatch(/^transcripts\/gemini-cli\/[a-zA-Z0-9._-]+\/[0-9]{4}-[0-9]{2}-[0-9]{2}-[A-Za-z0-9._-]+$/);
      expect(page.slug).not.toContain("..");

      // Real Claude Code JSONL record carrying sessionId + type:"user" stays claude-code!
      const claudeFile = join(dir, "claude-real.jsonl");
      writeFileSync(
        claudeFile,
        JSON.stringify({
          parentUuid: null,
          cwd: "/workspace/claude-app",
          sessionId: "11111111-2222-3333-4444-555555555555",
          type: "user",
          message: { role: "user", content: "Hello Claude" },
          timestamp: "2026-12-08T21:00:00.000Z",
        }) + "\n",
        "utf-8",
      );
      const parsedClaude = parseTranscriptJsonl(claudeFile)!;
      expect(parsedClaude.agent).toBe("claude-code");
      expect(parsedClaude.cwd).toBe("/workspace/claude-app");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prefix/parse parity for $set directories, invalid early cwd, .project_root precedence, >256KiB first message, >4MiB legacy JSON nested startTime, and unknown $rewindTo", async () => {
    const { parseTranscriptJsonl, transcriptPrefix } = await import("../bin/gstack-memory-ingest");
    const dir = mkdtempSync(join(tmpdir(), "gstack-gemini-parity-"));
    try {
      const projDir = join(dir, ".gemini", "tmp", "parity-proj");
      const chatsDir = join(projDir, "chats");
      mkdirSync(chatsDir, { recursive: true });

      // 1. $set changing directories keeps first valid directories in BOTH prefix and parse
      const fSetDir = join(chatsDir, "session-set-dir.jsonl");
      writeFileSync(
        fSetDir,
        [
          { sessionId: "setd0001", startTime: "2026-12-08T21:00:00.000Z", directories: ["/workspace/first"] },
          { $set: { directories: ["/workspace/second"] } },
          { id: "u1", timestamp: "2026-12-08T21:00:01.000Z", type: "user", content: "hi" },
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
      );
      expect(transcriptPrefix(fSetDir).cwd).toBe("/workspace/first");
      expect(parseTranscriptJsonl(fSetDir)!.cwd).toBe(transcriptPrefix(fSetDir).cwd);

      // 2. Invalid relative early cwd does not block later valid cwd in full parse or prefix
      const fRelCwd = join(chatsDir, "session-rel-cwd.jsonl");
      writeFileSync(
        fRelCwd,
        [
          { sessionId: "relc0001", startTime: "2026-12-08T21:00:00.000Z", cwd: "relative/bad" },
          { $set: { cwd: "/workspace/valid-abs" } },
          { id: "u1", timestamp: "2026-12-08T21:00:01.000Z", type: "user", content: "hi" },
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
      );
      expect(transcriptPrefix(fRelCwd).cwd).toBe("/workspace/valid-abs");
      expect(parseTranscriptJsonl(fRelCwd)!.cwd).toBe(transcriptPrefix(fRelCwd).cwd);

      // 3. .project_root takes precedence over inline directories (/dir add cannot hijack attribution)
      writeFileSync(join(projDir, ".project_root"), "/workspace/canonical-root\n");
      expect(transcriptPrefix(fSetDir).cwd).toBe("/workspace/canonical-root");
      expect(parseTranscriptJsonl(fSetDir)!.cwd).toBe("/workspace/canonical-root");

      // 4. Metadata header without startTime followed by a >256KiB timestamped first message
      const fLargeMsg = join(chatsDir, "session-large-first-msg.jsonl");
      writeFileSync(
        fLargeMsg,
        JSON.stringify({ sessionId: "larg0001", projectHash: "h", kind: "main" }) +
          "\n" +
          JSON.stringify({
            id: "u1",
            timestamp: "2026-12-08T21:30:00.000Z",
            type: "user",
            content: "x".repeat(300 * 1024),
          }) +
          "\n",
      );
      expect(transcriptPrefix(fLargeMsg).startedAt).toBe("2026-12-08T21:30:00.000Z");
      expect(parseTranscriptJsonl(fLargeMsg)!.start_time).toBe("2026-12-08T21:30:00.000Z");

      // 5. Unknown $rewindTo preserves prior messages and sets partial=true
      const fBadRewind = join(chatsDir, "session-bad-rewind.jsonl");
      writeFileSync(
        fBadRewind,
        [
          { sessionId: "rewd0001", startTime: "2026-12-08T21:00:00.000Z" },
          { id: "u1", timestamp: "2026-12-08T21:00:01.000Z", type: "user", content: "keep this turn" },
          { $rewindTo: "missing-id" },
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
      );
      const rewound = parseTranscriptJsonl(fBadRewind)!;
      expect(rewound.partial).toBe(true);
      expect(rewound.message_count).toBe(1);
      expect(rewound.body).toContain("keep this turn");

      // 6. Oversized (>4MiB) legacy JSON with NO top-level startTime and a nested "startTime" inside messages
      // must NOT spoof a post-cutoff startTime in prefix extraction!
      const fHugeLegacy = join(chatsDir, "session-huge-legacy.json");
      const hugePayload = JSON.stringify({
        sessionId: "huge0001",
        projectHash: "h",
        messages: [
          {
            id: "m1",
            timestamp: "2025-01-01T00:00:00.000Z",
            type: "user",
            content: 'tool output {"startTime":"2026-12-08T23:59:59.000Z"} ' + "a".repeat(4 * 1024 * 1024 + 4096),
          },
        ],
      });
      writeFileSync(fHugeLegacy, hugePayload, "utf-8");
      expect(transcriptPrefix(fHugeLegacy).startedAt).toBe("");
      expect(transcriptPrefix(fHugeLegacy).cwd).toBe("/workspace/canonical-root");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hardening parity: $set.messages timestamp fallback, directories+$set.cwd precedence, oversized legacy inline cwd, and hashed fallback sessionId", async () => {
    const { parseTranscriptJsonl, transcriptPrefix, buildTranscriptPage } = await import(
      "../bin/gstack-memory-ingest"
    );
    const dir = mkdtempSync(join(tmpdir(), "gstack-gemini-harden-"));
    try {
      const chatsDir = join(dir, ".gemini", "tmp", "harden-proj", "chats");
      mkdirSync(chatsDir, { recursive: true });

      // 1. $set.messages supplies firstMsgTs when startTime is absent (matching parseGeminiTranscript)
      const fSetMsgs = join(chatsDir, "session-set-msgs.jsonl");
      writeFileSync(
        fSetMsgs,
        [
          { sessionId: "setm0001", projectHash: "h", kind: "main" },
          {
            $set: {
              messages: [
                { id: "m1", timestamp: "2026-12-08T22:10:00.000Z", type: "user", content: "from $set.messages" },
              ],
            },
          },
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
      );
      expect(transcriptPrefix(fSetMsgs).startedAt).toBe("2026-12-08T22:10:00.000Z");
      expect(parseTranscriptJsonl(fSetMsgs)!.start_time).toBe("2026-12-08T22:10:00.000Z");

      // 2. Header directories:[A] followed by $set.cwd:B without sidecar (even without trailing newline)
      const fDirThenCwd = join(chatsDir, "session-dir-then-cwd.jsonl");
      writeFileSync(
        fDirThenCwd,
        [
          { sessionId: "dirc0001", startTime: "2026-12-08T21:00:00.000Z", directories: ["/workspace/dir-a"] },
          { id: "u1", timestamp: "2026-12-08T21:00:01.000Z", type: "user", content: "hi" },
          { $set: { cwd: "/workspace/explicit-b" } },
        ]
          .map((r) => JSON.stringify(r))
          .join("\n"),
      );
      expect(transcriptPrefix(fDirThenCwd).cwd).toBe("/workspace/explicit-b");
      expect(parseTranscriptJsonl(fDirThenCwd)!.cwd).toBe("/workspace/explicit-b");

      // 3. Oversized (>4MiB) legacy JSON without sidecar: top-level inline cwd/directories extracted, nested payload ignored
      const pad = "a".repeat(4 * 1024 * 1024 + 4096);
      const fHugeCwd = join(chatsDir, "session-huge-cwd.json");
      writeFileSync(
        fHugeCwd,
        JSON.stringify({
          sessionId: "hugecwd1",
          projectHash: "h",
          startTime: "2026-12-08T21:05:00.000Z",
          cwd: "/workspace/huge-inline",
          directories: ["/workspace/huge-fallback"],
          messages: [{ id: "m1", timestamp: "2026-12-08T21:05:01.000Z", type: "user", content: pad }],
        }),
        "utf-8",
      );
      expect(transcriptPrefix(fHugeCwd)).toEqual({
        cwd: "/workspace/huge-inline",
        startedAt: "2026-12-08T21:05:00.000Z",
      });
      expect(parseTranscriptJsonl(fHugeCwd)!.cwd).toBe("/workspace/huge-inline");

      const fHugeDir = join(chatsDir, "session-huge-dir.json");
      writeFileSync(
        fHugeDir,
        JSON.stringify({
          sessionId: "hugedir1",
          projectHash: "h",
          directories: ["/workspace/huge-dir-only"],
          messages: [{ id: "m1", timestamp: "2026-12-08T21:05:01.000Z", type: "user", content: pad }],
        }),
        "utf-8",
      );
      expect(transcriptPrefix(fHugeDir).cwd).toBe("/workspace/huge-dir-only");
      expect(parseTranscriptJsonl(fHugeDir)!.cwd).toBe("/workspace/huge-dir-only");

      const fHugeSpoof = join(chatsDir, "session-huge-spoof.json");
      writeFileSync(
        fHugeSpoof,
        JSON.stringify({
          sessionId: "hugespf1",
          projectHash: "h",
          messages: [
            {
              id: "m1",
              timestamp: "2026-12-08T21:05:01.000Z",
              type: "user",
              content: '{"cwd":"/workspace/spoofed"} ' + pad,
            },
          ],
        }),
        "utf-8",
      );
      expect(transcriptPrefix(fHugeSpoof).cwd).toBe("");

      // 3b. Oversized (>4MiB) legacy JSON with top-level startTime + messages but no sessionId/projectHash
      const fHugeNoId = join(chatsDir, "session-huge-noid.json");
      writeFileSync(
        fHugeNoId,
        JSON.stringify({
          startTime: "2026-12-08T21:12:00.000Z",
          cwd: "/workspace/huge-noid",
          messages: [{ id: "m1", timestamp: "2026-12-08T21:12:01.000Z", type: "user", content: pad }],
        }),
        "utf-8",
      );
      expect(transcriptPrefix(fHugeNoId)).toEqual({
        cwd: "/workspace/huge-noid",
        startedAt: "2026-12-08T21:12:00.000Z",
      });

      // 3b2. Oversized (>4MiB) legacy JSON whose "messages" key falls past 64 KiB still retains root startTime
      // while failing closed on inline cwd when root depth cannot be JSON-parsed.
      const fHugeWideHdr = join(chatsDir, "session-huge-widehdr.json");
      writeFileSync(
        fHugeWideHdr,
        JSON.stringify({
          sessionId: "hugewide1",
          startTime: "2026-12-08T21:14:00.000Z",
          summary: "w".repeat(70_000),
          messages: [{ id: "m1", timestamp: "2026-12-08T21:14:01.000Z", type: "user", content: pad }],
        }),
        "utf-8",
      );
      expect(transcriptPrefix(fHugeWideHdr)).toEqual({
        cwd: "",
        startedAt: "2026-12-08T21:14:00.000Z",
      });

      // 3c. JSONL with >256KiB first turn followed by $set.cwd (no sidecar) still finds $set.cwd in prefix
      const fLateSetCwd = join(chatsDir, "session-late-set-cwd.jsonl");
      writeFileSync(
        fLateSetCwd,
        [
          { sessionId: "late0001", startTime: "2026-12-08T21:20:00.000Z", directories: ["/workspace/early-dir"] },
          { id: "m1", timestamp: "2026-12-08T21:20:01.000Z", type: "user", content: "x".repeat(300 * 1024) },
          { $set: { cwd: "/workspace/late-explicit" } },
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
      );
      expect(transcriptPrefix(fLateSetCwd).cwd).toBe("/workspace/late-explicit");
      expect(parseTranscriptJsonl(fLateSetCwd)!.cwd).toBe("/workspace/late-explicit");

      // 3d. $set.messages followed by $patch.removeIds or $rewindTo keeps prefix firstMsgTs in lockstep
      const fRewindTs = join(chatsDir, "session-rewind-ts.jsonl");
      writeFileSync(
        fRewindTs,
        [
          { sessionId: "rwts0001", projectHash: "h", kind: "main" },
          {
            $set: {
              messages: [
                { id: "m1", timestamp: "2026-12-08T20:00:00.000Z", type: "user", content: "removed" },
                { id: "m2", timestamp: "2026-12-08T22:30:00.000Z", type: "user", content: "kept" },
              ],
            },
          },
          { $patch: { removeIds: ["m1"] } },
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
      );
      expect(transcriptPrefix(fRewindTs).startedAt).toBe("2026-12-08T22:30:00.000Z");
      expect(parseTranscriptJsonl(fRewindTs)!.start_time).toBe("2026-12-08T22:30:00.000Z");

      // 4. Same-day sessions missing metadata sessionId never collide in the 12-char page slug slice
      const fNoId1 = join(chatsDir, "session-2026-12-08T10-00-aaaa1111.jsonl");
      const fNoId2 = join(chatsDir, "session-2026-12-08T14-30-bbbb2222.jsonl");
      for (const [fp, ts] of [
        [fNoId1, "2026-12-08T10:00:00.000Z"],
        [fNoId2, "2026-12-08T14:30:00.000Z"],
      ] as const) {
        writeFileSync(
          fp,
          JSON.stringify({ id: "u1", timestamp: ts, type: "user", content: "hi" }) +
            "\n" +
            JSON.stringify({ id: "g1", timestamp: ts, type: "gemini", content: "hello" }) +
            "\n",
        );
      }
      const p1 = parseTranscriptJsonl(fNoId1)!;
      const p2 = parseTranscriptJsonl(fNoId2)!;
      expect(p1.session_id).not.toBe(p2.session_id);
      expect(p1.session_id.slice(0, 12)).not.toBe(p2.session_id.slice(0, 12));
      expect(buildTranscriptPage(fNoId1, p1).slug).not.toBe(buildTranscriptPage(fNoId2, p2).slug);
      // Deterministic across repeated parses
      expect(parseTranscriptJsonl(fNoId1)!.session_id).toBe(p1.session_id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === "win32")(
  "Gemini CLI ~/.gemini/tmp end-to-end discovery, cutoff, overrides, symlink containment, and secret scan",
  () => {
    test("discovers and ingests JSONL, legacy JSON, subagent sessions, and projects.json fallback; ignores non-chat dirs", () => {
      const b = makeBox("transcript_ingest_mode: recent\n");
      try {
        const appA = b.repo("acme/alpha");
        const appB = b.repo("acme/beta");
        const now = Date.now();
        const ts1 = new Date(now - 60_000).toISOString();
        const ts2 = new Date(now - 30_000).toISOString();
        const ts3 = new Date(now - 15_000).toISOString();

        // 1. Main JSONL session attributed via .project_root
        b.writeGeminiJsonl(
          "alpha-proj",
          "session-2026-12-08T21-00-aaaa1111.jsonl",
          [
            { sessionId: "aaaa1111-0000-0000-0000-000000000001", projectHash: "h1", startTime: ts1, lastUpdated: ts1, kind: "main" },
            { id: "m1", timestamp: ts1, type: "user", content: "Inspect alpha auth" },
            { id: "m2", timestamp: ts1, type: "gemini", content: "Auth looks solid", toolCalls: [{ id: "t1", name: "grep_search", args: {}, status: "success", timestamp: ts1 }] },
          ],
          { projectRoot: appA },
        );

        // 2. Legacy single-JSON session attributed via ~/.gemini/projects.json (no .project_root)
        writeFileSync(
          join(b.home, ".gemini", "projects.json"),
          JSON.stringify({ projects: { [appB]: "beta-proj" } }),
          "utf-8",
        );
        b.writeGeminiLegacyJson("beta-proj", "session-2026-12-08T21-01-bbbb2222.json", {
          sessionId: "bbbb2222-0000-0000-0000-000000000002",
          projectHash: "h2",
          startTime: ts2,
          lastUpdated: ts2,
          messages: [
            { id: "1", timestamp: ts2, type: "user", content: "Debug beta cache" },
            { id: "2", timestamp: ts2, type: "gemini", content: "Found stale TTL" },
          ],
        });

        // 3. Subagent JSONL nested under chats/<parentId>/ with directories[0]
        b.writeGeminiJsonl(
          "alpha-proj",
          "subagent-cccc3333.jsonl",
          [
            { sessionId: "cccc3333-0000-0000-0000-000000000003", projectHash: "h1", startTime: ts3, lastUpdated: ts3, kind: "subagent", directories: [appA] },
            { id: "s1", timestamp: ts3, type: "user", content: "Audit tests" },
            { id: "s2", timestamp: ts3, type: "gemini", content: "All green" },
          ],
          { subagentParent: "aaaa1111-0000-0000-0000-000000000001" },
        );

        // Noise files outside chats/ and dotfiles that must never be walked
        const noiseDirs = [
          join(b.home, ".gemini", "tmp", "alpha-proj", "checkpoints"),
          join(b.home, ".gemini", "tmp", "alpha-proj", "logs"),
        ];
        for (const d of noiseDirs) mkdirSync(d, { recursive: true });
        writeFileSync(
          join(noiseDirs[0], "checkpoint-1.json"),
          JSON.stringify({ sessionId: "noise-chk", startTime: ts1, messages: [{ id: "1", type: "user", content: "noise" }] }),
        );
        writeFileSync(
          join(noiseDirs[1], "debug.jsonl"),
          JSON.stringify({ sessionId: "noise-log", startTime: ts1 }) + "\n",
        );
        writeFileSync(
          join(b.home, ".gemini", "tmp", "alpha-proj", "chats", ".hidden-temp.jsonl"),
          JSON.stringify({ sessionId: "hidden-tmp", startTime: ts1 }) + "\n",
        );

        const probe = b.run(["--probe"]);
        expect(probe.status).toBe(0);
        expect(probe.stdout).toContain("Total files in window: 3");

        const bulk = b.run(["--bulk", "--quiet"]);
        expect(bulk.status).toBe(0);
        const pages = b.importedPages();
        expect(pages).toHaveLength(3);
        expect(pages.some((p) => p.slug.includes("transcripts/gemini-cli/acme-alpha/") && p.slug.includes("aaaa1111"))).toBe(true);
        expect(pages.some((p) => p.slug.includes("transcripts/gemini-cli/acme-beta/") && p.slug.includes("bbbb2222"))).toBe(true);
        expect(pages.some((p) => p.slug.includes("transcripts/gemini-cli/acme-alpha/") && p.slug.includes("cccc3333"))).toBe(true);

        const alphaPage = pages.find((p) => p.slug.includes("aaaa1111"))!;
        expect(alphaPage.body).toContain("agent: gemini-cli");
        expect(alphaPage.body).toContain("git_remote: github.com/acme/alpha");
        expect(alphaPage.body).toContain("Inspect alpha auth");
        expect(alphaPage.body).toContain("### Tool call: grep_search");
      } finally {
        b.cleanup();
      }
    });

    test("new@ cutoff boundary filters pre-cutoff/missing-start Gemini sessions and ingests new sessions on subsequent incremental syncs", () => {
      const now = Date.now();
      const cutoffMs = Math.floor((now - 60_000) / 1000) * 1000;
      const cutoff = isoSec(cutoffMs);
      const b = makeBox(`transcript_ingest_mode: new@${cutoff}\n`);
      try {
        const app = b.repo("acme/cutoff-app");

        // 1ms BEFORE cutoff, even though file mtime and lastUpdated are NOW -> must be excluded
        b.writeGeminiJsonl(
          "cutoff-proj",
          "session-pre.jsonl",
          [
            {
              sessionId: "pre00001-0000-0000-0000-000000000001",
              startTime: new Date(cutoffMs - 1).toISOString(),
              lastUpdated: new Date(now).toISOString(),
              kind: "main",
            },
            { id: "m1", timestamp: new Date(now).toISOString(), type: "user", content: "appended later" },
          ],
          { projectRoot: app, mtimeMs: now },
        );

        // Missing startTime and missing message timestamp -> must be excluded (missing-start)
        b.writeGeminiJsonl(
          "cutoff-proj",
          "session-nostart.jsonl",
          [
            { sessionId: "nost0001-0000-0000-0000-000000000002", projectHash: "h", kind: "main" },
            { id: "m1", type: "user", content: "no timestamp at all" },
          ],
          { projectRoot: app },
        );

        // Exact cutoff boundary (startTime === cutoff) -> must be included
        b.writeGeminiJsonl(
          "cutoff-proj",
          "session-exact.jsonl",
          [
            { sessionId: "exac0001-0000-0000-0000-000000000003", startTime: new Date(cutoffMs).toISOString(), kind: "main" },
            { id: "m1", timestamp: new Date(cutoffMs).toISOString(), type: "user", content: "exact boundary session 1" },
            { id: "m2", timestamp: new Date(cutoffMs + 500).toISOString(), type: "gemini", content: "handled session 1" },
          ],
          { projectRoot: app },
        );

        // Legacy pretty-printed .json AFTER cutoff -> must be included
        b.writeGeminiLegacyJson(
          "cutoff-proj",
          "session-after-legacy.json",
          {
            sessionId: "lega0001-0000-0000-0000-000000000004",
            projectHash: "h",
            startTime: new Date(cutoffMs + 1000).toISOString(),
            lastUpdated: new Date(cutoffMs + 2000).toISOString(),
            messages: [
              { id: "1", timestamp: new Date(cutoffMs + 1000).toISOString(), type: "user", content: "legacy post-cutoff" },
              { id: "2", timestamp: new Date(cutoffMs + 1500).toISOString(), type: "gemini", content: "done" },
            ],
          },
          { projectRoot: app },
        );

        const probe = b.run(["--probe"]);
        expect(probe.status).toBe(0);
        expect(probe.stdout).toContain("Total files in window: 2");
        expect(probe.stdout).toMatch(/Excluded \(pre-cutoff\):\s+1/);
        expect(probe.stdout).toMatch(/Excluded \(missing start\):\s+1/);

        // First sync
        const sync1 = b.run(["--incremental", "--quiet"]);
        expect(sync1.status).toBe(0);
        expect(sync1.stderr).not.toContain("0 transcript sessions ingested");
        const slugs1 = b.importedPages().map((p) => p.slug);
        expect(slugs1).toHaveLength(2);
        expect(slugs1.some((s) => s.includes("exac0001"))).toBe(true);
        expect(slugs1.some((s) => s.includes("lega0001"))).toBe(true);
        expect(slugs1.some((s) => s.includes("pre00001") || s.includes("nost0001"))).toBe(false);

        // New Gemini session created later; subsequent --incremental ingests ONLY the new session
        b.writeGeminiJsonl(
          "cutoff-proj",
          "session-next.jsonl",
          [
            { sessionId: "next0001-0000-0000-0000-000000000005", startTime: new Date(cutoffMs + 5000).toISOString(), kind: "main" },
            { id: "m1", timestamp: new Date(cutoffMs + 5000).toISOString(), type: "user", content: "follow-up task" },
            { id: "m2", timestamp: new Date(cutoffMs + 6000).toISOString(), type: "gemini", content: "follow-up solved" },
          ],
          { projectRoot: app },
        );

        const sync2 = b.run(["--incremental"]);
        expect(sync2.status).toBe(0);
        expect(sync2.stderr).not.toContain("0 transcript sessions ingested");
        expect(sync2.stdout).toMatch(/written:\s+1/);
        expect(sync2.stdout).toMatch(/skipped \(dedup\):\s+2/);
        const slugs2 = b.importedPages().map((p) => p.slug);
        expect(slugs2).toHaveLength(3);
        expect(slugs2.some((s) => s.includes("next0001"))).toBe(true);
      } finally {
        b.cleanup();
      }
    });

    test("honors GEMINI_CLI_HOME and GEMINI_CONFIG_DIR overrides and symlinked root override", () => {
      const b = makeBox("transcript_ingest_mode: recent\n");
      try {
        const app = b.repo("acme/override-app");
        const ts = new Date().toISOString();

        // Default ~/.gemini session (must be ignored when override is set)
        b.writeGeminiJsonl(
          "home-proj",
          "session-home.jsonl",
          [
            { sessionId: "home0001-0000-0000-0000-000000000001", startTime: ts, kind: "main" },
            { id: "m1", timestamp: ts, type: "user", content: "from default home" },
          ],
          { projectRoot: app },
        );

        // GEMINI_CLI_HOME=<isolated> -> expects <isolated>/.gemini/tmp/...
        const cliHome = join(b.home, "isolated-cli-home");
        b.writeGeminiJsonl(
          "cli-proj",
          "session-clihome.jsonl",
          [
            { sessionId: "clih0001-0000-0000-0000-000000000002", startTime: ts, kind: "main" },
            { id: "m1", timestamp: ts, type: "user", content: "from GEMINI_CLI_HOME" },
          ],
          { geminiRoot: join(cliHome, ".gemini"), projectRoot: app },
        );

        const rCli = b.run(["--bulk", "--quiet"], { GEMINI_CLI_HOME: cliHome });
        expect(rCli.status).toBe(0);
        const slugs = b.importedPages().map((p) => p.slug);
        expect(slugs).toHaveLength(1);
        expect(slugs[0]).toContain("clih0001");

        // Symlinked GEMINI_CONFIG_DIR (like macOS /var -> /private/var)
        const realCfg = join(b.home, "real-gemini-cfg");
        const linkCfg = join(b.home, "linked-gemini-cfg");
        b.writeGeminiJsonl(
          "cfg-proj",
          "session-cfg.jsonl",
          [
            { sessionId: "cfg00001-0000-0000-0000-000000000003", startTime: ts, kind: "main" },
            { id: "m1", timestamp: ts, type: "user", content: "from symlinked GEMINI_CONFIG_DIR" },
          ],
          { geminiRoot: realCfg, projectRoot: app },
        );
        symlinkSync(realCfg, linkCfg);

        const rCfg = b.run(["--probe"], { GEMINI_CONFIG_DIR: linkCfg });
        expect(rCfg.status).toBe(0);
        expect(rCfg.stdout).toContain("Total files in window: 1");
      } finally {
        b.cleanup();
      }
    });

    test("blocks symlink escapes (file, project dir, chats dir, tmp dir, .project_root, projects.json, and symlink loops)", () => {
      const b = makeBox("transcript_ingest_mode: recent\n");
      try {
        const app = b.repo("acme/safe-app");
        const ts = new Date().toISOString();

        // Create outside secret transcript + outside metadata outside ~/.gemini/tmp
        const outsideDir = join(b.home, "outside-secret");
        mkdirSync(join(outsideDir, "chats"), { recursive: true });
        const outsideTranscript = join(outsideDir, "chats", "session-escape.jsonl");
        writeFileSync(
          outsideTranscript,
          JSON.stringify({ sessionId: "escp0001-0000-0000-0000-000000000001", startTime: ts, directories: [app] }) +
            "\n" +
            JSON.stringify({ id: "m1", timestamp: ts, type: "user", content: "OUTSIDE_SECRET_MUST_NOT_INGEST" }) +
            "\n",
          "utf-8",
        );
        const outsideProjectRoot = join(outsideDir, "outside-root.txt");
        writeFileSync(outsideProjectRoot, app + "\n", "utf-8");

        // 1. Valid project with one valid session + file symlink escape + directory loop
        b.writeGeminiJsonl(
          "legit-proj",
          "session-legit.jsonl",
          [
            { sessionId: "legi0001-0000-0000-0000-000000000002", startTime: ts, kind: "main" },
            { id: "m1", timestamp: ts, type: "user", content: "legitimate session" },
          ],
          { projectRoot: app },
        );
        const legitChats = join(b.home, ".gemini", "tmp", "legit-proj", "chats");
        symlinkSync(outsideTranscript, join(legitChats, "session-escaped-file.jsonl"));
        symlinkSync(legitChats, join(legitChats, "loop-dir"));

        // 2. Project dir symlink escaping outside tmp/
        symlinkSync(outsideDir, join(b.home, ".gemini", "tmp", "escaped-proj"));

        // 3. chats/ dir symlink escaping outside project dir
        const projWithEscapedChats = join(b.home, ".gemini", "tmp", "proj-bad-chats");
        mkdirSync(projWithEscapedChats, { recursive: true });
        writeFileSync(join(projWithEscapedChats, ".project_root"), app + "\n", "utf-8");
        symlinkSync(join(outsideDir, "chats"), join(projWithEscapedChats, "chats"));

        // 4. .project_root symlink escaping outside project dir -> must not attribute
        const projBadRoot = join(b.home, ".gemini", "tmp", "proj-bad-root");
        mkdirSync(join(projBadRoot, "chats"), { recursive: true });
        symlinkSync(outsideProjectRoot, join(projBadRoot, ".project_root"));
        writeFileSync(
          join(projBadRoot, "chats", "session-badroot.jsonl"),
          JSON.stringify({ sessionId: "badr0001-0000-0000-0000-000000000003", startTime: ts }) +
            "\n" +
            JSON.stringify({ id: "m1", timestamp: ts, type: "user", content: "unattributed via escaped root" }) +
            "\n",
          "utf-8",
        );

        // 5. projects.json symlink escaping outside ~/.gemini -> must not attribute
        const outsideProjectsJson = join(outsideDir, "projects.json");
        writeFileSync(outsideProjectsJson, JSON.stringify({ projects: { [app]: "proj-bad-root" } }), "utf-8");
        symlinkSync(outsideProjectsJson, join(b.home, ".gemini", "projects.json"));

        const bulk = b.run(["--bulk", "--quiet"]);
        expect(bulk.status).toBe(0);
        const pages = b.importedPages();
        expect(pages).toHaveLength(1);
        expect(pages[0].slug).toContain("legi0001");
        expect(pages[0].body).not.toContain("OUTSIDE_SECRET_MUST_NOT_INGEST");

        // 5b. Cross-project symlink alias inside tmp/ (allowed-alias -> denied-target) must NOT attribute via alias in projects.json
        const deniedRepo = b.repo("acme/denied-repo");
        const allowedRepo = b.repo("acme/allowed-repo");
        b.writeGeminiJsonl(
          "denied-target",
          "session-denied.jsonl",
          [
            { sessionId: "deny0001-0000-0000-0000-000000000009", startTime: ts, kind: "main" },
            { id: "m1", timestamp: ts, type: "user", content: "DENIED_PROJECT_SESSION" },
          ],
        );
        const aliasPath = join(b.home, ".gemini", "tmp", "allowed-alias");
        symlinkSync(join(b.home, ".gemini", "tmp", "denied-target"), aliasPath);
        const realProjectsJson = join(b.home, "isolated-alias-gemini");
        mkdirSync(join(realProjectsJson, "tmp", "denied-target", "chats"), { recursive: true });
        writeFileSync(
          join(realProjectsJson, "projects.json"),
          JSON.stringify({ projects: { [allowedRepo]: "allowed-alias", [deniedRepo]: "denied-target" } }),
          "utf-8",
        );
        writeFileSync(
          join(realProjectsJson, "tmp", "denied-target", "chats", "session-d.jsonl"),
          JSON.stringify({ sessionId: "dny20001-0000-0000-0000-000000000010", startTime: ts }) +
            "\n" +
            JSON.stringify({ id: "m1", timestamp: ts, type: "user", content: "owned by denied-target" }) +
            "\n",
        );
        symlinkSync(
          join(realProjectsJson, "tmp", "denied-target"),
          join(realProjectsJson, "tmp", "allowed-alias"),
        );
        const aliasProbe = b.run(["--probe"], { GEMINI_CONFIG_DIR: realProjectsJson });
        expect(aliasProbe.status).toBe(0);
        // Only the real denied-target session is counted (1 file, never duplicated via allowed-alias)
        expect(aliasProbe.stdout).toContain("Total files in window: 1");
        // Direct prefix/parse through the alias path must refuse containment (never attribute to allowedRepo)
        const aliasedSession = join(realProjectsJson, "tmp", "allowed-alias", "chats", "session-d.jsonl");
        expect(resolveGeminiProjectCwd(aliasedSession)).toBe("");
        expect(readContainedGeminiFile(aliasedSession)).toBeNull();

        // 6. ~/.gemini/tmp itself symlinked outside ~/.gemini -> rejected completely (0 files)
        const cfgWithBadTmp = join(b.home, "gemini-bad-tmp");
        mkdirSync(cfgWithBadTmp, { recursive: true });
        symlinkSync(join(b.home, ".gemini", "tmp"), join(cfgWithBadTmp, "tmp"));
        const badTmpProbe = b.run(["--probe"], { GEMINI_CONFIG_DIR: cfgWithBadTmp });
        expect(badTmpProbe.status).toBe(0);
        expect(badTmpProbe.stdout).toContain("Total files in window: 0");
      } finally {
        b.cleanup();
      }
    });

    test("--scan-secrets catches JSON-escaped secrets in rendered Gemini transcripts while letting clean sessions through", () => {
      const b = makeBox("transcript_ingest_mode: recent\n");
      try {
        const app = b.repo("acme/secret-app");
        const ts = new Date().toISOString();
        const marker = 'SYNTHETIC_GEMINI_TOKEN="';
        const fakeGitleaksDir = installFakeGitleaks(b.home, marker);

        const dirtyFile = b.writeGeminiJsonl(
          "sec-proj",
          "session-dirty.jsonl",
          [
            { sessionId: "dirt0001-0000-0000-0000-000000000001", startTime: ts, kind: "main" },
            { id: "m1", timestamp: ts, type: "user", content: `export ${marker}not-a-real-secret"` },
          ],
          { projectRoot: app },
        );
        // Premise: raw JSONL escapes the quote, so the raw file does not contain the unescaped marker.
        expect(readFileSync(dirtyFile, "utf-8")).not.toContain(marker);

        b.writeGeminiJsonl(
          "sec-proj",
          "session-clean.jsonl",
          [
            { sessionId: "clen0001-0000-0000-0000-000000000002", startTime: ts, kind: "main" },
            { id: "m1", timestamp: ts, type: "user", content: "Completely clean conversation" },
            { id: "m2", timestamp: ts, type: "gemini", content: "All good" },
          ],
          { projectRoot: app },
        );

        const r = b.run(["--bulk", "--scan-secrets"], {
          PATH: `${fakeGitleaksDir}:${b.binDir}:${process.env.PATH || ""}`,
        });
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(/skipped \(secret-scan\):\s+1/);
        expect(r.stderr).toMatch(/\[secret-scan match\] .*\/\.gemini\/tmp\/.+\.jsonl/);
        const pages = b.importedPages();
        expect(pages).toHaveLength(1);
        expect(pages[0].slug).toContain("clen0001");
      } finally {
        b.cleanup();
      }
    });

    test("walkChatsDir skips non-subagent subdirectories (e.g. chats/archive) while keeping valid subagent dirs", () => {
      const b = makeBox("transcript_ingest_mode: recent\n");
      try {
        const app = b.repo("acme/layout-app");
        const ts = new Date().toISOString();
        const parentUuid = "aaaa1111-0000-0000-0000-000000000001";

        b.writeGeminiJsonl(
          "layout-proj",
          "session-2026-12-08T21-00-aaaa1111.jsonl",
          [
            { sessionId: parentUuid, startTime: ts, kind: "main" },
            { id: "m1", timestamp: ts, type: "user", content: "main session" },
          ],
          { projectRoot: app },
        );
        b.writeGeminiJsonl(
          "layout-proj",
          "subagent-cccc3333.jsonl",
          [
            { sessionId: "cccc3333-0000-0000-0000-000000000003", startTime: ts, kind: "subagent" },
            { id: "s1", timestamp: ts, type: "user", content: "subagent session" },
          ],
          { subagentParent: parentUuid },
        );

        // Non-subagent subdirs under chats/ must be skipped during walk and ancestry check
        const chatsDir = join(b.home, ".gemini", "tmp", "layout-proj", "chats");
        for (const bogus of ["archive", "backup"]) {
          const bogusDir = join(chatsDir, bogus);
          mkdirSync(bogusDir, { recursive: true });
          const bogusFile = join(bogusDir, `session-${bogus}.jsonl`);
          writeFileSync(
            bogusFile,
            JSON.stringify({ sessionId: `${bogus}001`, startTime: ts, kind: "main" }) +
              "\n" +
              JSON.stringify({ id: "m1", timestamp: ts, type: "user", content: "archived noise" }) +
              "\n",
          );
          expect(resolveGeminiChatAncestry(bogusFile)).toBeNull();
        }
        expect(resolveGeminiChatAncestry(join(chatsDir, parentUuid, "subagent-cccc3333.jsonl"))).not.toBeNull();

        const walked = [...walkGeminiSessionFiles(0, { HOME: b.home })];
        expect(walked).toHaveLength(2);
        expect(walked.some((p) => p.includes("/archive/") || p.includes("/backup/"))).toBe(false);

        const probe = b.run(["--probe"]);
        expect(probe.status).toBe(0);
        expect(probe.stdout).toContain("Total files in window: 2");
      } finally {
        b.cleanup();
      }
    });

    test("O_NONBLOCK prevents FIFOs at .project_root, projects.json, or chat files from blocking sync", () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "gstack-gemini-fifo-")));
      try {
        const geminiRoot = join(dir, ".gemini");
        const projDir = join(geminiRoot, "tmp", "fifo-proj");
        const chatsDir = join(projDir, "chats");
        mkdirSync(chatsDir, { recursive: true });

        const fifoRoot = join(projDir, ".project_root");
        const fifoRegistry = join(geminiRoot, "projects.json");
        const fifoChat = join(chatsDir, "session-fifo.jsonl");
        for (const p of [fifoRoot, fifoRegistry, fifoChat]) {
          const r = spawnSync("mkfifo", [p], { encoding: "utf-8", timeout: 5_000 });
          expect(r.status).toBe(0);
        }

        const realChat = join(chatsDir, "session-real.jsonl");
        writeFileSync(
          realChat,
          JSON.stringify({ sessionId: "fifo0001", startTime: "2026-12-08T21:00:00.000Z", kind: "main" }) +
            "\n" +
            JSON.stringify({ id: "m1", timestamp: "2026-12-08T21:00:01.000Z", type: "user", content: "hi" }) +
            "\n",
        );

        // None of these may block; all must fail closed on FIFOs.
        expect(resolveGeminiProjectCwd(realChat)).toBe("");
        expect(readContainedGeminiFile(fifoChat)).toBeNull();
        expect(geminiTranscriptPrefix(fifoChat)).toEqual({ cwd: "", startedAt: "" });
        expect(parseGeminiTranscript(fifoChat)).toBeNull();
        // Regular chat file still parses cleanly despite FIFO sidecars
        expect(parseGeminiTranscript(realChat)?.session_id).toBe("fifo0001");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);
