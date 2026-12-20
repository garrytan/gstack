/**
 * End-to-end regression suite for gbrain memory write, sync, and recall across
 * .gbrain-source pinned repositories, linked worktrees, and outside-repo dirs.
 *
 * Uses a stateful local fake gbrain CLI shim that models gbrain's real source
 * resolution order (--source > GBRAIN_SOURCE > .gbrain-source > default),
 * federated search vs pinned-source search, gbrain sync --source <id>, and
 * gbrain import <dir>. Zero network calls, zero live gbrain dependency.
 */

import { describe, it, expect, afterEach } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { spawnSync } from "child_process";
import {
  generateGBrainContextLoad,
  generateGBrainSaveResults,
} from "../scripts/resolvers/gbrain";
import { HOST_PATHS, type TemplateContext } from "../scripts/resolvers/types";
import { semanticRecall } from "../lib/gstack-decision-semantic";
import { renderDecisionLogBody } from "../bin/gstack-memory-ingest";
import { bunIsolationArgs } from "../lib/bun-isolation";

const REPO_ROOT = resolve(import.meta.dir, "..");
const BIN_DIR = join(REPO_ROOT, "bin");
const IS_WIN = process.platform === "win32";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

function buildCtx(skillName: string): TemplateContext {
  return {
    skillName,
    tmplPath: "/tmp/" + skillName + "/SKILL.md.tmpl",
    host: "claude",
    paths: HOST_PATHS.claude,
  };
}

const FAKE_GBRAIN_IMPL = "import fs from \"node:fs\";\nimport path from \"node:path\";\n\nconst STATE = process.env.FAKE_GBRAIN_STATE;\nconst load = () => JSON.parse(fs.readFileSync(STATE, \"utf-8\"));\nconst save = (s) => fs.writeFileSync(STATE, JSON.stringify(s, null, 2), \"utf-8\");\n\nfunction findDotSource(startDir) {\n  let cur = path.resolve(startDir);\n  while (true) {\n    const f = path.join(cur, \".gbrain-source\");\n    if (fs.existsSync(f)) {\n      const v = fs.readFileSync(f, \"utf-8\").trim();\n      if (v) return v;\n    }\n    const parent = path.dirname(cur);\n    if (parent === cur) return null;\n    cur = parent;\n  }\n}\n\nfunction walkMd(root, base = root, out = []) {\n  if (!fs.existsSync(root)) return out;\n  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {\n    if (ent.name === \".git\") continue;\n    const full = path.join(root, ent.name);\n    if (ent.isDirectory()) walkMd(full, base, out);\n    else if (ent.isFile() && ent.name.endsWith(\".md\")) {\n      const rel = path.relative(base, full).split(path.sep).join(\"/\");\n      out.push({ full, rel, slug: rel.replace(/\\.md$/i, \"\").toLowerCase() });\n    }\n  }\n  return out;\n}\n\nfunction flagVal(args, names) {\n  for (let i = 0; i < args.length; i++) {\n    if (names.includes(args[i]) && i + 1 < args.length) return args[i + 1];\n  }\n  return null;\n}\n\nfunction positional(args, start = 1) {\n  const valueFlags = new Set([\"--source\", \"--source-id\", \"--repo\", \"--path\", \"--name\", \"--limit\", \"--type\", \"--tag\", \"--updated-after\", \"--sort\"]);\n  const out = [];\n  for (let i = start; i < args.length; i++) {\n    if (valueFlags.has(args[i])) { i++; continue; }\n    if (args[i].startsWith(\"-\")) continue;\n    out.push(args[i]);\n  }\n  return out;\n}\n\nfunction updateCounts(state) {\n  for (const src of state.sources) {\n    src.page_count = Object.keys(state.pages[src.id] || {}).length;\n  }\n}\n\nconst args = process.argv.slice(2);\nconst state = load();\nstate.calls.push({ cwd: process.cwd(), args });\nsave(state);\n\nconst cmd = args[0] || \"\";\nconst explicitSource = flagVal(args, [\"--source\", \"--source-id\"]);\nconst allSources = args.includes(\"--all-sources\");\nconst dotSource = findDotSource(process.cwd());\n\nif (cmd === \"--version\") {\n  console.log(\"gbrain 0.48.5\");\n  process.exit(0);\n}\nif (cmd === \"--help\") {\n  console.log(\"  import <dir>\\n  sync\\n  put\\n  get\\n  search\\n  query\\n  list\");\n  process.exit(0);\n}\nif (cmd === \"sources\" && args[1] === \"list\") {\n  updateCounts(state);\n  save(state);\n  console.log(JSON.stringify({ sources: state.sources }));\n  process.exit(0);\n}\nif (cmd === \"sources\" && args[1] === \"add\") {\n  const id = args[2];\n  const local_path = flagVal(args, [\"--path\"]);\n  const federated = args.includes(\"--federated\");\n  if (!state.sources.some((s) => s.id === id)) {\n    state.sources.push({ id, local_path, federated, page_count: 0 });\n  }\n  updateCounts(state);\n  save(state);\n  console.log(JSON.stringify({ id, local_path, federated }));\n  process.exit(0);\n}\nif (cmd === \"put\") {\n  const slug = positional(args)[0];\n  if (!slug) process.exit(1);\n  const target = explicitSource || process.env.GBRAIN_SOURCE || dotSource || \"default\";\n  const body = fs.readFileSync(0, \"utf-8\");\n  state.pages[target] ||= {};\n  state.pages[target][slug.toLowerCase()] = body;\n  updateCounts(state);\n  save(state);\n  console.log(\"Saved \" + slug + \" to \" + target);\n  process.exit(0);\n}\nif (cmd === \"get\") {\n  const slug = (positional(args)[0] || \"\").toLowerCase();\n  const asJson = args.includes(\"--json\");\n  let scope;\n  if (explicitSource) scope = [explicitSource];\n  else if (allSources) scope = state.sources.filter((s) => s.federated).map((s) => s.id);\n  else if (process.env.GBRAIN_SOURCE || dotSource) scope = [process.env.GBRAIN_SOURCE || dotSource];\n  else scope = state.sources.filter((s) => s.federated).map((s) => s.id);\n  for (const sid of scope) {\n    const body = (state.pages[sid] || {})[slug];\n    if (body !== undefined) {\n      if (asJson) console.log(JSON.stringify({ slug, source_id: sid, compiled_truth: body, content: body }));\n      else process.stdout.write(body);\n      process.exit(0);\n    }\n  }\n  console.error(\"Page not found: \" + slug);\n  process.exit(1);\n}\nif (cmd === \"sync\" && args.includes(\"--help\")) { console.log(\"Usage: gbrain sync [--source <id>] [--repo <path>]\"); process.exit(0); }\nif (cmd === \"sync\") {\n  const sid = explicitSource || process.env.GBRAIN_SOURCE || dotSource || \"default\";\n  const src = state.sources.find((s) => s.id === sid);\n  if (!src || !src.local_path) {\n    console.error(\"Unknown sync source: \" + sid);\n    process.exit(1);\n  }\n  state.pages[sid] ||= {};\n  let imported = 0;\n  for (const f of walkMd(src.local_path)) {\n    state.pages[sid][f.slug] = fs.readFileSync(f.full, \"utf-8\");\n    imported++;\n  }\n  updateCounts(state);\n  save(state);\n  console.log(imported + \" pages imported\");\n  process.exit(0);\n}\nif (cmd === \"import\") {\n  const dir = positional(args)[0];\n  const target = explicitSource || process.env.GBRAIN_SOURCE || dotSource || \"default\";\n  if (!dir || !fs.existsSync(dir)) process.exit(1);\n  state.pages[target] ||= {};\n  let imported = 0;\n  for (const f of walkMd(dir)) {\n    state.pages[target][f.slug] = fs.readFileSync(f.full, \"utf-8\");\n    imported++;\n  }\n  updateCounts(state);\n  save(state);\n  console.log(JSON.stringify({ status: \"success\", source_id: target, imported, skipped: 0, errors: 0, total_files: imported }));\n  process.exit(0);\n}\nif (cmd === \"search\" || cmd === \"query\") {\n  const q = (positional(args)[0] || \"\").toLowerCase();\n  let scope;\n  if (explicitSource) scope = [explicitSource];\n  else if (allSources) scope = state.sources.filter((s) => s.federated).map((s) => s.id);\n  else if (process.env.GBRAIN_SOURCE || dotSource) scope = [process.env.GBRAIN_SOURCE || dotSource];\n  else scope = state.sources.filter((s) => s.federated).map((s) => s.id);\n  const hits = [];\n  for (const sid of scope) {\n    for (const [slug, body] of Object.entries(state.pages[sid] || {})) {\n      if (body.toLowerCase().includes(q) || slug.toLowerCase().includes(q)) {\n        const line = body.split(\"\\n\").find((l) => l.toLowerCase().includes(q)) || slug;\n        hits.push(\"[0.95] \" + slug + \" -- \" + line.trim().slice(0, 120));\n      }\n    }\n  }\n  if (hits.length === 0) console.log(\"No results.\");\n  else console.log(hits.join(\"\\n\"));\n  process.exit(0);\n}\nif (cmd === \"list\") {\n  const asJson = args.includes(\"--json\");\n  let scope;\n  if (explicitSource) scope = [explicitSource];\n  else if (allSources) scope = state.sources.filter((s) => s.federated).map((s) => s.id);\n  else if (process.env.GBRAIN_SOURCE || dotSource) scope = [process.env.GBRAIN_SOURCE || dotSource];\n  else scope = state.sources.filter((s) => s.federated).map((s) => s.id);\n  const rows = [];\n  for (const sid of scope) {\n    for (const [slug, body] of Object.entries(state.pages[sid] || {})) {\n      rows.push({ slug, source_id: sid, title: slug, type: \"page\", body });\n    }\n  }\n  if (asJson) console.log(JSON.stringify({ pages: rows.map(({ slug, source_id, title, type }) => ({ slug, source_id, title, type })) }));\n  else console.log(rows.map((r) => r.slug + \"\\t\" + r.type + \"\\t\" + r.title).join(\"\\n\"));\n  process.exit(0);\n}\nprocess.exit(1);";

function installStatefulFakeGbrain(
  fakeBin: string,
  stateFile: string,
  initialSources: Array<{ id: string; local_path: string | null; federated: boolean }>,
): void {
  mkdirSync(fakeBin, { recursive: true });
  const initialState = {
    sources: initialSources.map((s) => ({ ...s, page_count: 0 })),
    pages: {} as Record<string, Record<string, string>>,
    calls: [] as Array<{ cwd: string; args: string[] }>,
  };
  writeFileSync(stateFile, JSON.stringify(initialState, null, 2), "utf-8");

  const helperJs = join(fakeBin, "fake-gbrain-impl.mjs");
  writeFileSync(helperJs, FAKE_GBRAIN_IMPL, "utf-8");

  const shimPath = join(fakeBin, "gbrain");
  writeFileSync(
    shimPath,
    '#!/usr/bin/env bash\nexec node "' + dirname(shimPath) + '/fake-gbrain-impl.mjs" "$@"\n',
    "utf-8",
  );
  chmodSync(shimPath, 0o755);
}

describe("Defect 1: resolver source scoping and context-load isolation from .gbrain-source", () => {
  it("generateGBrainSaveResults explicitly targets --source default so .gbrain-source cannot hijack skill writes", () => {
    const ceoOut = generateGBrainSaveResults(buildCtx("plan-ceo-review"));
    expect(ceoOut).toContain('gbrain put "ceo-plans/<feature-slug>" --source default < "<page-file>"');

    const genericOut = generateGBrainSaveResults(buildCtx("custom-skill"));
    expect(genericOut).toContain('gbrain put "<slug>" --source default < "<page-file>"');
  });

  it("generateGBrainContextLoad searches and reads with --all-sources so pinned repos still recall memory", () => {
    const out = generateGBrainContextLoad(buildCtx("plan-ceo-review"));
    expect(out).toContain('gbrain search "<keywords>" --all-sources');
    expect(out).toContain('gbrain get "<slug>" --all-sources');
  });

  it.skipIf(IS_WIN)("gstack-brain-context-load escapes .gbrain-source in process.cwd() so federated memory is recalled from a pinned repo root", () => {
    const root = makeTempDir("gstack-ctx-load-");
    const home = join(root, "home");
    const gbrainDir = join(home, ".gbrain");
    const fakeBin = join(root, "fake-bin");
    const stateFile = join(root, "gbrain-state.json");
    const repoDir = join(root, "pinned-repo");
    const skillFile = join(root, "SKILL.md");

    mkdirSync(gbrainDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(gbrainDir, "config.json"), JSON.stringify({ engine: "pglite" }), "utf-8");
    writeFileSync(join(repoDir, ".gbrain-source"), "acme-code\n", "utf-8");
    writeFileSync(
      skillFile,
      [
        "---",
        "name: test-skill",
        "gbrain:",
        "  schema: 1",
        "  context_queries:",
        "    - id: prior-memory",
        "      kind: vector",
        '      query: "SENTINEL_CONTEXT_RECALL"',
        '      render_as: "Prior memory"',
        "    - id: recent-pages",
        "      kind: list",
        "      limit: 5",
        '      render_as: "Recent pages"',
        "---",
        "# test",
        "",
      ].join("\n"),
      "utf-8",
    );

    installStatefulFakeGbrain(fakeBin, stateFile, [
      { id: "acme-code", local_path: repoDir, federated: false },
      { id: "default", local_path: null, federated: true },
    ]);

    const env = {
      ...process.env,
      HOME: home,
      GBRAIN_HOME: home,
      PATH: fakeBin + ":" + (process.env.PATH || ""),
      FAKE_GBRAIN_STATE: stateFile,
    };

    const put = spawnSync("gbrain", ["put", "learnings/acme/ctx-test", "--source", "default"], {
      cwd: repoDir,
      input: "---\ntitle: Context Recall\n---\nSENTINEL_CONTEXT_RECALL_42\n",
      encoding: "utf-8",
      env,
      timeout: 15_000,
    });
    expect(put.status).toBe(0);

    const load = spawnSync(
      "bun",
      [...bunIsolationArgs(), join(BIN_DIR, "gstack-brain-context-load.ts"), "--skill-file", skillFile, "--repo", "acme"],
      { cwd: repoDir, encoding: "utf-8", env, timeout: 15_000 },
    );
    expect(load.status).toBe(0);
    expect(load.stdout).toContain("SENTINEL_CONTEXT_RECALL_42");
    expect(load.stdout).toContain("learnings/acme/ctx-test");
  });
});

describe("Defects 2 & 3: end-to-end 6-memory-kind round-trip across pinned repo, second worktree, and outside-repo", () => {
  it.skipIf(IS_WIN)("syncs artifacts worktree into gstack-artifacts-<user>, ingests all 6 memory kinds, redacts expunged decisions, and recalls from all 3 CWDs", () => {
    const root = makeTempDir("gstack-6kind-");
    const home = join(root, "home");
    const gstackHome = join(root, "custom-state-root");
    const gbrainDir = join(home, ".gbrain");
    const worktree = join(home, ".gstack-brain-worktree");
    const remoteGit = join(root, "artifacts-remote.git");
    const fakeBin = join(root, "fake-bin");
    const stateFile = join(root, "gbrain-state.json");
    const pinnedRepo = join(root, "acme-repo");
    const secondWorktree = join(root, "acme-repo-wt2");
    const outsideDir = join(root, "outside");

    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(gbrainDir, { recursive: true });
    mkdirSync(pinnedRepo, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(gbrainDir, "config.json"), JSON.stringify({ engine: "pglite" }), "utf-8");

    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HOME: home,
      USER: "alice",
      GSTACK_STATE_ROOT: gstackHome,
      GSTACK_HOME: gstackHome,
      GSTACK_BRAIN_WORKTREE: worktree,
      GBRAIN_HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
      PATH: fakeBin + ":" + (process.env.PATH || ""),
      FAKE_GBRAIN_STATE: stateFile,
    };
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Alice\n\temail = alice@example.com\n", "utf-8");

    expect(spawnSync("git", ["init", "-q", "-b", "main", pinnedRepo], { env, timeout: 15_000 }).status).toBe(0);
    writeFileSync(join(pinnedRepo, ".gbrain-source"), "acme-code\n", "utf-8");
    writeFileSync(join(pinnedRepo, "README.md"), "# Acme\n", "utf-8");
    expect(spawnSync("git", ["-C", pinnedRepo, "add", "."], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync("git", ["-C", pinnedRepo, "commit", "-q", "-m", "init"], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync("git", ["-C", pinnedRepo, "worktree", "add", "-q", "-b", "feat/wt2", secondWorktree], { env, timeout: 15_000 }).status).toBe(0);
    expect(existsSync(join(secondWorktree, ".gbrain-source"))).toBe(true);

    installStatefulFakeGbrain(fakeBin, stateFile, [
      { id: "acme-code", local_path: pinnedRepo, federated: false },
      { id: "default", local_path: null, federated: true },
    ]);

    expect(spawnSync("git", ["init", "--bare", "-q", "-b", "main", remoteGit], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-artifacts-init"), ["--remote", remoteGit], { env, encoding: "utf-8", timeout: 30_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-config"), ["set", "artifacts_sync_mode", "full"], { env, encoding: "utf-8", timeout: 15_000 }).status).toBe(0);
    const wireup = spawnSync(join(BIN_DIR, "gstack-gbrain-source-wireup"), ["--source-id", "gstack-artifacts-alice"], {
      env: { ...env, GSTACK_BRAIN_NO_SYNC: "1" },
      encoding: "utf-8",
      timeout: 30_000,
    });
    expect(wireup.status).toBe(0);

    const beforeSources = JSON.parse(readFileSync(stateFile, "utf-8")).sources;
    const artBefore = beforeSources.find((s: { id: string }) => s.id === "gstack-artifacts-alice");
    expect(artBefore).toBeDefined();
    expect(artBefore.page_count).toBe(0);

    const S1_PUT = "SENTINEL_1_SKILL_PUT_PAGE";
    const S2_CEO = "SENTINEL_2_CEO_PLAN_FILE";
    const S3_LEARN = "SENTINEL_3_LEARNING_JSONL";
    const S4_DECISION = "SENTINEL_4_ACTIVE_DECISION";
    const S4_REDACTED = "SENTINEL_4_SECRET_REDACTED_DECISION";
    const S5_RETRO = "SENTINEL_5_RETRO_SNAPSHOT_JSON";
    const S6_CKPT = "SENTINEL_6_CONTEXT_SAVE_CHECKPOINT";

    const projDir = join(gstackHome, "projects", "acme-app");
    mkdirSync(join(projDir, "ceo-plans"), { recursive: true });
    mkdirSync(join(projDir, "retros"), { recursive: true });
    mkdirSync(join(projDir, "checkpoints"), { recursive: true });

    const putSkill = spawnSync("gbrain", ["put", "ceo-plans/widget-launch", "--source", "default"], {
      cwd: pinnedRepo,
      input: '---\ntitle: "CEO Plan: Widget Launch"\ntags: [ceo-plan, widget-launch]\n---\n' + S1_PUT + "\n",
      encoding: "utf-8",
      env,
      timeout: 15_000,
    });
    expect(putSkill.status).toBe(0);

    writeFileSync(
      join(projDir, "ceo-plans", "2026-12-20-widget.md"),
      "# CEO Plan: Widget\n\n" + S2_CEO + "\n",
      "utf-8",
    );

    writeFileSync(
      join(projDir, "learnings.jsonl"),
      JSON.stringify({ key: "widget-cache", insight: S3_LEARN, confidence: 9 }) + "\n",
      "utf-8",
    );

    writeFileSync(
      join(projDir, "decisions.jsonl"),
      [
        JSON.stringify({ id: "dec-1", kind: "decide", ts: "2026-12-20T10:00:00Z", scope: "repo", decision: S4_DECISION, rationale: "fast local sync" }),
        JSON.stringify({ id: "dec-secret", kind: "decide", ts: "2026-12-20T10:01:00Z", scope: "repo", decision: S4_REDACTED, rationale: "should be expunged" }),
        JSON.stringify({ id: "dec-redact-1", kind: "redact", ts: "2026-12-20T10:02:00Z", supersedes: "dec-secret", reason: "expunged" }),
      ].join("\n") + "\n",
      "utf-8",
    );

    writeFileSync(
      join(projDir, "retros", "2026-12-20-1.json"),
      JSON.stringify({ date: "2026-12-20", window: "7d", summary: S5_RETRO, commits: 12 }, null, 2),
      "utf-8",
    );

    writeFileSync(
      join(projDir, "checkpoints", "2026-12-20-wip.md"),
      '---\ntitle: "WIP widget checkpoint"\nstatus: in-progress\nbranch: main\ntimestamp: 2026-12-20T12:00:00Z\n---\n\n# Working state\n\n' + S6_CKPT + "\n",
      "utf-8",
    );

    const syncPush = spawnSync(
      "bun",
      [...bunIsolationArgs(), join(BIN_DIR, "gstack-gbrain-sync.ts"), "--incremental", "--no-code", "--no-embed", "--quiet"],
      { cwd: pinnedRepo, encoding: "utf-8", env: { ...env, GSTACK_BRAIN_SOURCE_ID: "gstack-artifacts-alice" }, timeout: 60_000 },
    );
    expect(syncPush.status).toBe(0);

    const afterState = JSON.parse(readFileSync(stateFile, "utf-8"));
    const artAfter = afterState.sources.find((s: { id: string }) => s.id === "gstack-artifacts-alice");
    expect(artAfter.page_count).toBeGreaterThan(0);
    expect(Object.keys(afterState.pages["acme-code"] || {})).toHaveLength(0);

    const allSentinels = [S1_PUT, S2_CEO, S3_LEARN, S4_DECISION, S5_RETRO, S6_CKPT];
    for (const dir of [pinnedRepo, secondWorktree, outsideDir]) {
      for (const sentinel of allSentinels) {
        const search = spawnSync("gbrain", ["search", sentinel, "--all-sources"], {
          cwd: dir,
          encoding: "utf-8",
          env,
          timeout: 15_000,
        });
        expect(search.status).toBe(0);
        expect(search.stdout).toContain(sentinel);
      }
    }

    for (const sentinel of allSentinels) {
      const search = spawnSync("gbrain", ["search", sentinel], {
        cwd: outsideDir,
        encoding: "utf-8",
        env,
        timeout: 15_000,
      });
      expect(search.status).toBe(0);
      expect(search.stdout).toContain(sentinel);
    }

    const allStoredText = JSON.stringify(afterState.pages);
    expect(allStoredText).not.toContain(S4_REDACTED);

    const defaultSlugs = Object.keys(afterState.pages["default"] || {});
    expect(defaultSlugs.some((s) => s.includes("learnings/acme-app/"))).toBe(true);
    expect(defaultSlugs.some((s) => s.includes("decisions/acme-app/"))).toBe(true);
    expect(defaultSlugs.some((s) => s.includes("retros/acme-app/"))).toBe(true);
    expect(defaultSlugs.some((s) => s.includes("checkpoints/acme-app/"))).toBe(true);
    expect(defaultSlugs.some((s) => s.includes("_unattributed"))).toBe(false);

    const ckptSlug = defaultSlugs.find((s) => s.includes("checkpoints/acme-app/"))!;
    const ckptBody = afterState.pages["default"][ckptSlug];
    const fmBlock = ckptBody.slice(4, ckptBody.indexOf("\n---", 4));
    expect((fmBlock.match(/^title:/gm) || []).length).toBe(1);

    const semHits = semanticRecall(S4_DECISION, env);
    expect(semHits).not.toBeNull();
    expect(semHits!.some((h) => h.snippet.includes(S4_DECISION))).toBe(true);
  }, 30_000);

  it.skipIf(IS_WIN)("runBrainSyncPush catches up a 0-page artifacts source even when worktree is already at HEAD", () => {
    const root = makeTempDir("gstack-catchup-");
    const home = join(root, "home");
    const gstackHome = join(home, ".gstack");
    const gbrainDir = join(home, ".gbrain");
    const worktree = join(home, ".gstack-brain-worktree");
    const remoteGit = join(root, "remote.git");
    const fakeBin = join(root, "fake-bin");
    const stateFile = join(root, "gbrain-state.json");

    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(gbrainDir, { recursive: true });
    writeFileSync(join(gbrainDir, "config.json"), JSON.stringify({ engine: "pglite" }), "utf-8");

    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HOME: home,
      USER: "alice",
      GSTACK_HOME: gstackHome,
      GSTACK_BRAIN_WORKTREE: worktree,
      GBRAIN_HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
      PATH: fakeBin + ":" + (process.env.PATH || ""),
      FAKE_GBRAIN_STATE: stateFile,
    };
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Alice\n\temail = alice@example.com\n", "utf-8");

    installStatefulFakeGbrain(fakeBin, stateFile, [{ id: "default", local_path: null, federated: true }]);

    expect(spawnSync("git", ["init", "--bare", "-q", "-b", "main", remoteGit], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-artifacts-init"), ["--remote", remoteGit], { env, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-config"), ["set", "artifacts_sync_mode", "full"], { env, timeout: 15_000 }).status).toBe(0);

    const plan = join(gstackHome, "projects", "demo", "ceo-plans", "catchup.md");
    mkdirSync(dirname(plan), { recursive: true });
    writeFileSync(plan, "# Catchup Plan\n\nSENTINEL_CATCHUP_99\n", "utf-8");
    expect(spawnSync(join(BIN_DIR, "gstack-brain-enqueue"), ["projects/demo/ceo-plans/catchup.md"], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-brain-sync"), ["--once"], { env: { ...env, GSTACK_BRAIN_NO_SYNC: "1" }, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-gbrain-source-wireup"), ["--source-id", "gstack-artifacts-alice"], {
      env: { ...env, GSTACK_BRAIN_NO_SYNC: "1" },
      timeout: 30_000,
    }).status).toBe(0);

    const before = JSON.parse(readFileSync(stateFile, "utf-8")).sources.find((s: { id: string }) => s.id === "gstack-artifacts-alice");
    expect(before.page_count).toBe(0);

    const res = spawnSync(
      "bun",
      [...bunIsolationArgs(), join(BIN_DIR, "gstack-gbrain-sync.ts"), "--incremental", "--no-code", "--no-memory", "--no-embed", "--quiet"],
      { env, encoding: "utf-8", timeout: 60_000 },
    );
    expect(res.status).toBe(0);

    const after = JSON.parse(readFileSync(stateFile, "utf-8")).sources.find((s: { id: string }) => s.id === "gstack-artifacts-alice");
    expect(after.page_count).toBeGreaterThan(0);
  }, 30_000);

  it.skipIf(IS_WIN)("gstack-gbrain-source-wireup --probe matches Windows drive-letter local_path against MSYS worktree path", () => {
    const root = makeTempDir("gstack-wireup-winpath-");
    const fakeBin = join(root, "fake-bin");
    const gstackHome = join(root, ".gstack");
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(gstackHome, { recursive: true });
    const shim = join(fakeBin, "gbrain");
    writeFileSync(
      shim,
      [
        "#!/usr/bin/env bash",
        'if [ "$1" = "--version" ]; then echo "gbrain 0.18.2"; exit 0; fi',
        'if [ "$1" = "sources" ] && [ "$2" = "list" ]; then',
        "  printf '%s\\n' '{\"sources\":[{\"id\":\"win-artifacts\",\"local_path\":\"C:\\\\Users\\\\Alice\\\\.gstack-brain-worktree\",\"federated\":true}]}'",
        "  exit 0",
        "fi",
        "exit 1",
        "",
      ].join("\n"),
      "utf-8",
    );
    chmodSync(shim, 0o755);
    const r = spawnSync(
      join(BIN_DIR, "gstack-gbrain-source-wireup"),
      ["--probe", "--source-id", "win-artifacts"],
      {
        env: {
          ...(process.env as Record<string, string>),
          HOME: root,
          GSTACK_HOME: gstackHome,
          GSTACK_BRAIN_WORKTREE: "/c/Users/Alice/.gstack-brain-worktree",
          PATH: fakeBin + ":" + (process.env.PATH || ""),
        },
        encoding: "utf-8",
        timeout: 15_000,
      },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("source_status=registered (/c/Users/Alice/.gstack-brain-worktree)");
  });

  it("oversized decision logs retain newest complete non-redacted entries instead of truncating newest decisions", () => {
    const events: string[] = [];
    for (let i = 1; i <= 40; i++) {
      events.push(
        JSON.stringify({
          id: "dec-" + i,
          kind: "decide",
          ts: "2026-12-20T00:" + String(i).padStart(2, "0") + ":00Z",
          scope: "repo",
          decision: "DECISION_ENTRY_" + i + "_" + "x".repeat(120),
          rationale: "bounded test rationale",
        }),
      );
    }
    events.push(
      JSON.stringify({
        id: "dec-redacted",
        kind: "decide",
        ts: "2026-12-20T00:58:00Z",
        scope: "repo",
        decision: "SECRET_REDACTED_LATEST",
      }),
      JSON.stringify({
        id: "redact-latest",
        kind: "redact",
        ts: "2026-12-20T00:59:00Z",
        supersedes: "dec-redacted",
      }),
    );
    const rendered = renderDecisionLogBody(events.join("\n") + "\n", 1000);
    expect(rendered.length).toBeLessThanOrEqual(1000);
    expect(rendered).toContain("DECISION_ENTRY_40_");
    expect(rendered).not.toContain("DECISION_ENTRY_1_");
    expect(rendered).not.toContain("SECRET_REDACTED_LATEST");
  });

  it.skipIf(IS_WIN)("surfaces failed gbrain sync on a populated artifacts source and retries on the next idle run", () => {
    const root = makeTempDir("gstack-sync-retry-");
    const home = join(root, "home");
    const gstackHome = join(home, ".gstack");
    const gbrainDir = join(home, ".gbrain");
    const worktree = join(home, ".gstack-brain-worktree");
    const remoteGit = join(root, "remote.git");
    const fakeBin = join(root, "fake-bin");
    const stateFile = join(root, "gbrain-state.json");
    const failFlag = join(root, "fail-sync.flag");

    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(gbrainDir, { recursive: true });
    writeFileSync(join(gbrainDir, "config.json"), JSON.stringify({ engine: "pglite" }), "utf-8");
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Alice\n\temail = alice@example.com\n", "utf-8");

    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HOME: home,
      USER: "alice",
      GSTACK_HOME: gstackHome,
      GSTACK_BRAIN_WORKTREE: worktree,
      GBRAIN_HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
      PATH: fakeBin + ":" + (process.env.PATH || ""),
      FAKE_GBRAIN_STATE: stateFile,
      FAKE_GBRAIN_FAIL_SYNC_FILE: failFlag,
    };

    installStatefulFakeGbrain(fakeBin, stateFile, [{ id: "default", local_path: null, federated: true }]);
    const shimPath = join(fakeBin, "gbrain");
    writeFileSync(
      shimPath,
      [
        "#!/usr/bin/env bash",
        'if [ "${1:-}" = "sync" ] && [ "${2:-}" != "--help" ] && [ -f "${FAKE_GBRAIN_FAIL_SYNC_FILE:-}" ]; then',
        '  echo "simulated sync failure" >&2',
        "  exit 1",
        "fi",
        'exec node "' + dirname(shimPath) + '/fake-gbrain-impl.mjs" "$@"',
        "",
      ].join("\n"),
      "utf-8",
    );
    chmodSync(shimPath, 0o755);

    expect(spawnSync("git", ["init", "--bare", "-q", "-b", "main", remoteGit], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-artifacts-init"), ["--remote", remoteGit], { env, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-config"), ["set", "artifacts_sync_mode", "full"], { env, timeout: 15_000 }).status).toBe(0);

    const plan1 = join(gstackHome, "projects", "demo", "ceo-plans", "plan-1.md");
    mkdirSync(dirname(plan1), { recursive: true });
    writeFileSync(plan1, "# Plan 1\n\nSENTINEL_RETRY_PLAN_1\n", "utf-8");
    expect(spawnSync(join(BIN_DIR, "gstack-brain-enqueue"), ["projects/demo/ceo-plans/plan-1.md"], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-brain-sync"), ["--once"], { env, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-gbrain-source-wireup"), ["--source-id", "gstack-artifacts-alice"], { env, timeout: 30_000 }).status).toBe(0);

    const afterSeed = JSON.parse(readFileSync(stateFile, "utf-8")).sources.find((s: { id: string }) => s.id === "gstack-artifacts-alice");
    expect(afterSeed.page_count).toBeGreaterThan(0);

    const plan2 = join(gstackHome, "projects", "demo", "ceo-plans", "plan-2.md");
    writeFileSync(plan2, "# Plan 2\n\nSENTINEL_RETRY_PLAN_2\n", "utf-8");
    writeFileSync(failFlag, "fail\n", "utf-8");
    const failedRun = spawnSync(
      "bun",
      [...bunIsolationArgs(), join(BIN_DIR, "gstack-gbrain-sync.ts"), "--incremental", "--no-code", "--no-memory", "--no-embed", "--quiet"],
      { env, encoding: "utf-8", timeout: 60_000 },
    );
    expect(failedRun.status).toBe(1);
    const failedState = JSON.parse(readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8"));
    const failedStage = failedState.last_stages.find((s: { name: string }) => s.name === "brain-sync");
    expect(failedStage.ok).toBe(false);
    expect(failedStage.summary).toContain("gbrain sync --source gstack-artifacts-alice failed");

    rmSync(failFlag, { force: true });
    const retryRun = spawnSync(
      "bun",
      [...bunIsolationArgs(), join(BIN_DIR, "gstack-gbrain-sync.ts"), "--incremental", "--no-code", "--no-memory", "--no-embed", "--quiet"],
      { env, encoding: "utf-8", timeout: 60_000 },
    );
    expect(retryRun.status).toBe(0);
    const finalState = JSON.parse(readFileSync(stateFile, "utf-8"));
    expect(JSON.stringify(finalState.pages["gstack-artifacts-alice"] || {})).toContain("SENTINEL_RETRY_PLAN_2");
  }, 30_000);

  it("renderDecisionLogBody handles empty/all-redacted logs, malformed JSONL lines, and a single oversized decision", () => {
    expect(renderDecisionLogBody("", 500)).toBe("_No non-redacted decisions recorded._\n");
    expect(renderDecisionLogBody("{malformed json line\n\n", 500)).toBe("_No non-redacted decisions recorded._\n");
    const allRedacted = [
      JSON.stringify({ id: "d1", kind: "decide", ts: "2026-12-20T00:00:00Z", scope: "repo", decision: "SECRET_ONLY" }),
      JSON.stringify({ id: "r1", kind: "redact", ts: "2026-12-20T00:01:00Z", supersedes: "d1" }),
    ].join("\n");
    expect(renderDecisionLogBody(allRedacted, 500)).toBe("_No non-redacted decisions recorded._\n");
    const singleBig = JSON.stringify({
      id: "d-big",
      kind: "decide",
      ts: "2026-12-20T00:02:00Z",
      scope: "repo",
      decision: "X".repeat(400),
    });
    const rendered = renderDecisionLogBody(singleBig + "\n", 100);
    expect(rendered.length).toBeLessThanOrEqual(100);
    expect(rendered.endsWith("\n")).toBe(true);
  });

  it("ingests global <state-root>/retros/*.json and uses a deterministic mtime-independent slug for decisions.jsonl", () => {
    const root = makeTempDir("gstack-ingest-deterministic-");
    const home = join(root, "home");
    const gstackHome = join(home, ".gstack");
    const gbrainDir = join(home, ".gbrain");
    const fakeBin = join(root, "fake-bin");
    const stateFile = join(root, "gbrain-state.json");
    mkdirSync(join(gstackHome, "retros"), { recursive: true });
    mkdirSync(join(gstackHome, "projects", "demo-app"), { recursive: true });
    mkdirSync(gbrainDir, { recursive: true });
    writeFileSync(join(gbrainDir, "config.json"), JSON.stringify({ engine: "pglite" }), "utf-8");

    writeFileSync(
      join(gstackHome, "retros", "2026-12-20-global.json"),
      JSON.stringify({ week: "2026-W51", highlight: "GLOBAL_RETRO_JSON_SENTINEL" }),
      "utf-8",
    );
    const decPath = join(gstackHome, "projects", "demo-app", "decisions.jsonl");
    writeFileSync(
      decPath,
      JSON.stringify({ id: "d1", kind: "decide", ts: "2026-12-19T12:00:00Z", scope: "repo", decision: "DAY1_SECRET_DECISION" }) + "\n",
      "utf-8",
    );
    utimesSync(decPath, new Date("2026-12-19T12:00:00Z"), new Date("2026-12-19T12:00:00Z"));

    installStatefulFakeGbrain(fakeBin, stateFile, [{ id: "default", local_path: null, federated: true }]);
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HOME: home,
      GSTACK_HOME: gstackHome,
      GBRAIN_HOME: home,
      PATH: fakeBin + ":" + (process.env.PATH || ""),
      FAKE_GBRAIN_STATE: stateFile,
    };

    const run1 = spawnSync(
      "bun",
      [...bunIsolationArgs(), join(BIN_DIR, "gstack-memory-ingest.ts"), "--sources", "retro,decision", "--quiet"],
      { env, encoding: "utf-8", timeout: 30_000 },
    );
    expect(run1.status).toBe(0);
    const st1 = JSON.parse(readFileSync(stateFile, "utf-8")).pages.default as Record<string, string>;
    expect(Object.values(st1).some((p) => p.includes("GLOBAL_RETRO_JSON_SENTINEL"))).toBe(true);
    expect(st1["decisions/demo-app/decisions"]).toContain("DAY1_SECRET_DECISION");

    rmSync(join(gstackHome, ".transcript-ingest-state.json"), { force: true });
    writeFileSync(
      decPath,
      [
        JSON.stringify({ id: "d1", kind: "decide", ts: "2026-12-19T12:00:00Z", scope: "repo", decision: "DAY1_SECRET_DECISION" }),
        JSON.stringify({ id: "r1", kind: "redact", ts: "2026-12-20T12:00:00Z", supersedes: "d1" }),
      ].join("\n") + "\n",
      "utf-8",
    );
    utimesSync(decPath, new Date("2026-12-20T12:00:00Z"), new Date("2026-12-20T12:00:00Z"));

    const run2 = spawnSync(
      "bun",
      [...bunIsolationArgs(), join(BIN_DIR, "gstack-memory-ingest.ts"), "--sources", "decision", "--quiet"],
      { env, encoding: "utf-8", timeout: 30_000 },
    );
    expect(run2.status).toBe(0);
    const st2 = JSON.parse(readFileSync(stateFile, "utf-8")).pages.default as Record<string, string>;
    const decisionSlugs = Object.keys(st2).filter((s) => s.startsWith("decisions/demo-app/"));
    expect(decisionSlugs).toEqual(["decisions/demo-app/decisions"]);
    expect(st2["decisions/demo-app/decisions"]).not.toContain("DAY1_SECRET_DECISION");
  }, 30_000);

  it.skipIf(IS_WIN)("redacts postgres DSN and Bearer tokens, fails closed on sync --help error, runs sync once, and honors autopilot/reclone guards", () => {
    const root = makeTempDir("gstack-sync-hardening-");
    const home = join(root, "home");
    const gstackHome = join(home, ".gstack");
    const gbrainDir = join(home, ".gbrain");
    const worktree = join(home, ".gstack-brain-worktree");
    const remoteGit = join(root, "remote.git");
    const fakeBin = join(root, "fake-bin");
    const syncCallsLog = join(root, "sync-calls.log");
    const modeFile = join(root, "mode.txt");

    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(gbrainDir, { recursive: true });
    writeFileSync(join(gbrainDir, "config.json"), JSON.stringify({ engine: "pglite" }), "utf-8");
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Alice\n\temail = alice@example.com\n", "utf-8");

    const shim = join(fakeBin, "gbrain");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(
      shim,
      [
        "#!/usr/bin/env bash",
        'MODE=$(cat "' + modeFile + '" 2>/dev/null || echo ok)',
        'if [ "$1" = "--version" ]; then echo "gbrain 0.18.2"; exit 0; fi',
        'if [ "$1" = "sources" ] && [ "$2" = "list" ]; then',
        '  if [ "$MODE" = "remote-url" ]; then',
        '    printf \'{"sources":[{"id":"gstack-artifacts-alice","local_path":"%s","page_count":7,"config":{"remote_url":"https://example.com/repo.git"}}]}\\n\' "' + worktree + '"',
        "  else",
        '    printf \'{"sources":[{"id":"gstack-artifacts-alice","local_path":"%s","page_count":7}]}\\n\' "' + worktree + '"',
        "  fi",
        "  exit 0",
        "fi",
        'if [ "$1" = "sync" ]; then',
        '  echo "gbrain $*" >> "' + syncCallsLog + '"',
        '  if [ "$MODE" = "fail-all" ]; then',
        '    echo "connect failed: postgres://postgres:PASSWORD@localhost:5432/gbrain Authorization: Bearer EXAMPLE_TOKEN_VALUE" >&2',
        "    exit 1",
        "  fi",
        '  if [ "$2" = "--help" ]; then echo "Usage: gbrain sync [--source <id>]"; exit 0; fi',
        "  exit 0",
        "fi",
        "exit 1",
        "",
      ].join("\n"),
      "utf-8",
    );
    chmodSync(shim, 0o755);

    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HOME: home,
      USER: "alice",
      GSTACK_HOME: gstackHome,
      GSTACK_BRAIN_WORKTREE: worktree,
      GBRAIN_HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
      PATH: fakeBin + ":" + (process.env.PATH || ""),
    };

    expect(spawnSync("git", ["init", "--bare", "-q", "-b", "main", remoteGit], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-artifacts-init"), ["--remote", remoteGit], { env, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-config"), ["set", "artifacts_sync_mode", "full"], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync("git", ["-C", gstackHome, "worktree", "add", "--detach", worktree, "HEAD"], { env, timeout: 15_000 }).status).toBe(0);

    writeFileSync(modeFile, "fail-all", "utf-8");
    const plan = join(gstackHome, "projects", "demo", "ceo-plans", "p1.md");
    mkdirSync(dirname(plan), { recursive: true });
    writeFileSync(plan, "# P1\n", "utf-8");
    const rFail = spawnSync(
      "bun",
      [...bunIsolationArgs(), join(BIN_DIR, "gstack-gbrain-sync.ts"), "--incremental", "--no-code", "--no-memory", "--no-embed", "--quiet"],
      { env, encoding: "utf-8", timeout: 60_000 },
    );
    expect(rFail.status).toBe(1);
    const rawState = readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8");
    expect(rawState).not.toContain("PASSWORD");
    expect(rawState).not.toContain("EXAMPLE_TOKEN_VALUE");
    expect(rawState).toContain("postgres://***REDACTED***");

    writeFileSync(modeFile, "ok", "utf-8");
    const lockPath = join(gbrainDir, "autopilot.lock");
    writeFileSync(lockPath, String(process.pid), "utf-8");
    const rAuto = spawnSync(
      "bun",
      [...bunIsolationArgs(), join(BIN_DIR, "gstack-gbrain-sync.ts"), "--incremental", "--no-code", "--no-memory", "--no-embed", "--quiet"],
      { env, encoding: "utf-8", timeout: 60_000 },
    );
    expect(rAuto.status).toBe(1);
    const autoStage = JSON.parse(readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8")).last_stages.find(
      (s: { name: string }) => s.name === "brain-sync",
    );
    expect(autoStage.summary).toContain("autopilot");
    rmSync(lockPath, { force: true });

    writeFileSync(modeFile, "remote-url", "utf-8");
    const rReclone = spawnSync(
      "bun",
      [...bunIsolationArgs(), join(BIN_DIR, "gstack-gbrain-sync.ts"), "--incremental", "--no-code", "--no-memory", "--no-embed", "--quiet"],
      { env, encoding: "utf-8", timeout: 60_000 },
    );
    expect(rReclone.status).toBe(1);
    const recloneStage = JSON.parse(readFileSync(join(gstackHome, ".gbrain-sync-state.json"), "utf-8")).last_stages.find(
      (s: { name: string }) => s.name === "brain-sync",
    );
    expect(recloneStage.summary).toContain("URL-managed");

    writeFileSync(modeFile, "ok", "utf-8");
    writeFileSync(syncCallsLog, "", "utf-8");
    writeFileSync(plan, "# P1 updated\n", "utf-8");
    const rOk = spawnSync(
      "bun",
      [...bunIsolationArgs(), join(BIN_DIR, "gstack-gbrain-sync.ts"), "--incremental", "--no-code", "--no-memory", "--no-embed", "--quiet"],
      { env, encoding: "utf-8", timeout: 60_000 },
    );
    expect(rOk.status).toBe(0);
    const actualSyncCalls = readFileSync(syncCallsLog, "utf-8")
      .trim()
      .split("\n")
      .filter((l) => l.startsWith("gbrain sync --source "));
    expect(actualSyncCalls).toEqual(["gbrain sync --source gstack-artifacts-alice"]);
  }, 30_000);

  it.skipIf(IS_WIN)("skill-end brain-sync clears ambient DATABASE_URL, runs gbrain in neutral CWD, and releases drain lock before sync", () => {
    const root = makeTempDir("gstack-skillend-isolation-");
    const home = join(root, "home");
    const gstackHome = join(home, ".gstack");
    const gbrainDir = join(home, ".gbrain");
    const worktree = join(home, ".gstack-brain-worktree");
    const appRepo = join(root, "app-repo");
    const remoteGit = join(root, "gstack-artifacts-alice.git");
    const fakeBin = join(root, "fake-bin");
    const callLog = join(root, "gbrain-env.log");

    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(gbrainDir, { recursive: true });
    mkdirSync(appRepo, { recursive: true });
    writeFileSync(join(gbrainDir, "config.json"), JSON.stringify({ engine: "pglite" }), "utf-8");
    writeFileSync(join(appRepo, ".env.local"), "DATABASE_URL=postgres://postgres:postgres@localhost:5439/app_local\n", "utf-8");
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Alice\n\temail = alice@example.com\n", "utf-8");

    const shim = join(fakeBin, "gbrain");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(
      shim,
      [
        "#!/usr/bin/env bash",
        'LOCK_HELD=no; [ -d "' + gstackHome + '/.brain-sync.lock.d" ] && LOCK_HELD=yes',
        'printf "cmd=%s cwd=%s db=%s gdb=%s lock=%s\\n" "$*" "$PWD" "${DATABASE_URL:-}" "${GBRAIN_DATABASE_URL:-}" "$LOCK_HELD" >> "' + callLog + '"',
        'if [ "$1" = "--version" ]; then echo "gbrain 0.18.2"; exit 0; fi',
        'if [ "$1" = "sources" ] && [ "$2" = "list" ]; then',
        "  printf '%s\\n' '{\"sources\":[{\"id\":\"gstack-artifacts-alice\",\"local_path\":\"" + worktree + "\",\"federated\":true}]}'",
        "  exit 0",
        "fi",
        'if [ "$1" = "sync" ] && [ "$2" = "--help" ]; then echo "Usage: gbrain sync [--source <id>]"; exit 0; fi',
        'if [ "$1" = "sync" ]; then exit 0; fi',
        "exit 1",
        "",
      ].join("\n"),
      "utf-8",
    );
    chmodSync(shim, 0o755);

    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HOME: home,
      USER: "alice",
      GSTACK_HOME: gstackHome,
      GSTACK_BRAIN_WORKTREE: worktree,
      GBRAIN_HOME: home,
      DATABASE_URL: "postgres://postgres:postgres@localhost:5438/wrong_app",
      GBRAIN_DATABASE_URL: "postgres://postgres:postgres@localhost:5437/other_brain",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
      PATH: fakeBin + ":" + (process.env.PATH || ""),
    };

    expect(spawnSync("git", ["init", "--bare", "-q", "-b", "main", remoteGit], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-artifacts-init"), ["--remote", remoteGit], { env, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-config"), ["set", "artifacts_sync_mode", "full"], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync("git", ["-C", gstackHome, "worktree", "add", "--detach", worktree, "HEAD"], { env, timeout: 15_000 }).status).toBe(0);

    const plan = join(gstackHome, "projects", "demo", "ceo-plans", "p1.md");
    mkdirSync(dirname(plan), { recursive: true });
    writeFileSync(plan, "# P1\n", "utf-8");
    expect(spawnSync(join(BIN_DIR, "gstack-brain-enqueue"), ["projects/demo/ceo-plans/p1.md"], { env, timeout: 15_000 }).status).toBe(0);

    const res = spawnSync(join(BIN_DIR, "gstack-brain-sync"), ["--once"], {
      cwd: appRepo,
      env,
      encoding: "utf-8",
      timeout: 30_000,
    });
    expect(res.status).toBe(0);

    const lines = readFileSync(callLog, "utf-8").trim().split("\n");
    expect(lines.some((l) => l.includes("cmd=sync --source gstack-artifacts-alice"))).toBe(true);
    for (const line of lines) {
      expect(line).not.toContain("wrong_app");
      expect(line).not.toContain("other_brain");
      expect(line).not.toContain("app_local");
      expect(line).not.toContain("cwd=" + appRepo);
      expect(line).toContain("db= gdb=");
      if (line.includes("cmd=sync --source ")) {
        expect(line).toContain("lock=no");
      }
    }

    // Unattended skill-end sync also enforces autopilot lock (no gbrain sync call while autopilot is active).
    writeFileSync(callLog, "", "utf-8");
    const lockPath = join(gbrainDir, "autopilot.lock");
    writeFileSync(lockPath, String(process.pid), "utf-8");
    writeFileSync(plan, "# P1 with autopilot active\n", "utf-8");
    expect(spawnSync(join(BIN_DIR, "gstack-brain-enqueue"), ["projects/demo/ceo-plans/p1.md"], { env, timeout: 15_000 }).status).toBe(0);
    const resAuto = spawnSync(join(BIN_DIR, "gstack-brain-sync"), ["--once"], {
      cwd: appRepo,
      env,
      encoding: "utf-8",
      timeout: 30_000,
    });
    expect(resAuto.status).toBe(0);
    const autoCalls = readFileSync(callLog, "utf-8");
    expect(autoCalls).not.toContain("cmd=sync --source ");
    expect(readFileSync(join(gstackHome, ".brain-sync-indexed-head"), "utf-8").trim()).toBe("pending");
    rmSync(lockPath, { force: true });
  }, 30_000);

  it.skipIf(IS_WIN)("refuses artifacts sync fail-closed on unwritable egress receipt and stamps synced worktree HEAD (not lagging state-root HEAD)", () => {
    const root = makeTempDir("gstack-egress-and-head-");
    const home = join(root, "home");
    const gstackHome = join(home, ".gstack");
    const gbrainDir = join(home, ".gbrain");
    const worktree = join(home, ".gstack-brain-worktree");
    const remoteGit = join(root, "gstack-artifacts-alice.git");
    const fakeBin = join(root, "fake-bin");
    const syncCallsLog = join(root, "sync-calls.log");

    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(gbrainDir, { recursive: true });
    writeFileSync(join(gbrainDir, "config.json"), JSON.stringify({ engine: "pglite" }), "utf-8");
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Alice\n\temail = alice@example.com\n", "utf-8");

    const shim = join(fakeBin, "gbrain");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(
      shim,
      [
        "#!/usr/bin/env bash",
        'if [ "$1" = "--version" ]; then echo "gbrain 0.18.2"; exit 0; fi',
        'if [ "$1" = "sources" ] && [ "$2" = "list" ]; then',
        "  printf '%s\\n' '{\"sources\":[{\"id\":\"gstack-artifacts-alice\",\"local_path\":\"" + worktree + "\",\"page_count\":7}]}'",
        "  exit 0",
        "fi",
        'if [ "$1" = "sync" ]; then',
        '  echo "gbrain $*" >> "' + syncCallsLog + '"',
        '  if [ "$2" = "--help" ]; then echo "Usage: gbrain sync [--source <id>]"; exit 0; fi',
        "  exit 0",
        "fi",
        "exit 1",
        "",
      ].join("\n"),
      "utf-8",
    );
    chmodSync(shim, 0o755);

    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HOME: home,
      USER: "alice",
      GSTACK_HOME: gstackHome,
      GSTACK_BRAIN_WORKTREE: worktree,
      GBRAIN_HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
      PATH: fakeBin + ":" + (process.env.PATH || ""),
    };

    expect(spawnSync("git", ["init", "--bare", "-q", "-b", "main", remoteGit], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-artifacts-init"), ["--remote", remoteGit], { env, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-config"), ["set", "artifacts_sync_mode", "full"], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync("git", ["-C", gstackHome, "worktree", "add", "--detach", worktree, "HEAD"], { env, timeout: 15_000 }).status).toBe(0);

    // 1. Unwritable egress receipt path fails closed with EGRESS_RECEIPT_FAILED and zero gbrain sync calls.
    rmSync(join(gstackHome, "security"), { recursive: true, force: true });
    writeFileSync(join(gstackHome, "security"), "blocking-file-not-a-dir", "utf-8");
    writeFileSync(syncCallsLog, "", "utf-8");
    const rEgress = spawnSync(
      "bun",
      [...bunIsolationArgs(), join(BIN_DIR, "gstack-gbrain-sync.ts"), "--artifacts-sync-only"],
      { env, encoding: "utf-8", timeout: 30_000 },
    );
    expect(rEgress.status).toBe(1);
    expect(rEgress.stderr).toContain("EGRESS_RECEIPT_FAILED");
    expect(readFileSync(syncCallsLog, "utf-8").trim()).toBe("");
    expect(readFileSync(join(gstackHome, ".brain-sync-indexed-head"), "utf-8").trim()).toBe("pending");
    rmSync(join(gstackHome, "security"), { force: true });

    // 2. When worktree is dirty/lagging behind GSTACK_HOME HEAD, .brain-sync-indexed-head stamps the worktree HEAD.
    const oldWtHead = spawnSync("git", ["-C", worktree, "rev-parse", "HEAD"], { env, encoding: "utf-8", timeout: 10_000 }).stdout.trim();
    const plan = join(gstackHome, "projects", "demo", "ceo-plans", "lag.md");
    mkdirSync(dirname(plan), { recursive: true });
    writeFileSync(plan, "# Lag test\n", "utf-8");
    expect(spawnSync("git", ["-C", gstackHome, "add", "-f", "projects/demo/ceo-plans/lag.md"], { env, timeout: 10_000 }).status).toBe(0);
    expect(spawnSync("git", ["-C", gstackHome, "commit", "-q", "-m", "newer state-root commit"], { env, timeout: 10_000 }).status).toBe(0);
    const newerStateHead = spawnSync("git", ["-C", gstackHome, "rev-parse", "HEAD"], { env, encoding: "utf-8", timeout: 10_000 }).stdout.trim();
    expect(newerStateHead).not.toBe(oldWtHead);

    const rLag = spawnSync(
      "bun",
      [...bunIsolationArgs(), join(BIN_DIR, "gstack-gbrain-sync.ts"), "--artifacts-sync-only", "--quiet"],
      { env, encoding: "utf-8", timeout: 30_000 },
    );
    expect(rLag.status).toBe(0);
    expect(readFileSync(join(gstackHome, ".brain-sync-indexed-head"), "utf-8").trim()).toBe(oldWtHead);
  }, 30_000);
  it.skipIf(IS_WIN)("sync_advanced_brain_worktree isolates ambient GBRAIN_DATABASE_URL/DATABASE_URL on Postgres and empty configs", () => {
    const root = makeTempDir("gstack-pg-empty-iso-");
    const home = join(root, "home");
    const gstackHome = join(home, ".gstack");
    const gbrainDir = join(home, ".gbrain");
    const worktree = join(home, ".gstack-brain-worktree");
    const remoteGit = join(root, "gstack-artifacts-alice.git");
    const fakeBin = join(root, "fake-bin");
    const callLog = join(root, "gbrain-calls.log");
    const prodBrainUrl = "postgres://postgres:postgres@localhost:5436/prod_brain";

    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(gbrainDir, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Alice\n\temail = alice@example.com\n", "utf-8");

    const shim = join(fakeBin, "gbrain");
    writeFileSync(
      shim,
      [
        "#!/usr/bin/env bash",
        'printf "cmd=%s db=%s gdb=%s\n" "$*" "${DATABASE_URL:-}" "${GBRAIN_DATABASE_URL:-}" >> "' + callLog + '"',
        'if [ "$1" = "--version" ]; then echo "gbrain 0.18.2"; exit 0; fi',
        'if [ "$1" = "sources" ] && [ "$2" = "list" ]; then',
        "  printf '%s\n' '{\"sources\":[{\"id\":\"gstack-artifacts-alice\",\"local_path\":\"" + worktree + "\",\"federated\":true}]}'",
        "  exit 0",
        "fi",
        'if [ "$1" = "sync" ] && [ "$2" = "--help" ]; then echo "Usage: gbrain sync [--source <id>]"; exit 0; fi',
        'if [ "$1" = "sync" ]; then exit 0; fi',
        "exit 1",
        "",
      ].join("\n"),
      "utf-8",
    );
    chmodSync(shim, 0o755);

    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HOME: home,
      USER: "alice",
      GSTACK_HOME: gstackHome,
      GSTACK_BRAIN_WORKTREE: worktree,
      GBRAIN_HOME: home,
      DATABASE_URL: "postgres://postgres:postgres@localhost:5438/wrong_app",
      GBRAIN_DATABASE_URL: "postgres://postgres:postgres@localhost:5437/other_brain",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
      PATH: fakeBin + ":" + (process.env.PATH || ""),
    };

    expect(spawnSync("git", ["init", "--bare", "-q", "-b", "main", remoteGit], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-artifacts-init"), ["--remote", remoteGit], { env, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-config"), ["set", "artifacts_sync_mode", "full"], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync("git", ["-C", gstackHome, "worktree", "add", "--detach", worktree, "HEAD"], { env, timeout: 15_000 }).status).toBe(0);

    // 1. Postgres config.json: ambient GBRAIN_DATABASE_URL must not hijack prod_brain.
    writeFileSync(join(gbrainDir, "config.json"), JSON.stringify({ database_url: prodBrainUrl }), "utf-8");
    const plan = join(gstackHome, "projects", "demo", "ceo-plans", "pg1.md");
    mkdirSync(dirname(plan), { recursive: true });
    writeFileSync(plan, "# PG1\n", "utf-8");
    expect(spawnSync(join(BIN_DIR, "gstack-brain-enqueue"), ["projects/demo/ceo-plans/pg1.md"], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-brain-sync"), ["--once"], { env, encoding: "utf-8", timeout: 30_000 }).status).toBe(0);

    const pgLines = readFileSync(callLog, "utf-8").trim().split("\n");
    expect(pgLines.some((l) => l.includes("cmd=sync --source gstack-artifacts-alice"))).toBe(true);
    for (const line of pgLines) {
      expect(line).not.toContain("other_brain");
      expect(line).not.toContain("wrong_app");
      expect(line).toContain("db=" + prodBrainUrl);
      expect(line).toMatch(/gdb=$/);
    }

    // 2. Empty {} config.json: both ambient DATABASE_URL and GBRAIN_DATABASE_URL must stay blank.
    writeFileSync(callLog, "", "utf-8");
    writeFileSync(join(gbrainDir, "config.json"), "{}", "utf-8");
    writeFileSync(plan, "# PG2 empty config\n", "utf-8");
    expect(spawnSync(join(BIN_DIR, "gstack-brain-enqueue"), ["projects/demo/ceo-plans/pg1.md"], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-brain-sync"), ["--once"], { env, encoding: "utf-8", timeout: 30_000 }).status).toBe(0);

    const emptyLines = readFileSync(callLog, "utf-8").trim().split("\n");
    expect(emptyLines.some((l) => l.includes("cmd=sync --source gstack-artifacts-alice"))).toBe(true);
    for (const line of emptyLines) {
      expect(line).not.toContain("other_brain");
      expect(line).not.toContain("wrong_app");
      expect(line).toContain("db= gdb=");
    }
  }, 30_000);

  it.skipIf(IS_WIN)("gstack-gbrain-source-wireup --advance-only --sync forwards --database-url and --source-id over pglite config", () => {
    const root = makeTempDir("gstack-wireup-forward-");
    const home = join(root, "home");
    const gstackHome = join(home, ".gstack");
    const gbrainDir = join(home, ".gbrain");
    const worktree = join(home, ".gstack-brain-worktree");
    const remoteGit = join(root, "gstack-artifacts-alice.git");
    const fakeBin = join(root, "fake-bin");
    const callLog = join(root, "wireup-gbrain.log");
    const targetUrl = "postgres://postgres:postgres@localhost:5435/target_brain";

    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(gbrainDir, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(gbrainDir, "config.json"), JSON.stringify({ engine: "pglite" }), "utf-8");
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Alice\n\temail = alice@example.com\n", "utf-8");

    const shim = join(fakeBin, "gbrain");
    writeFileSync(
      shim,
      [
        "#!/usr/bin/env bash",
        'printf "cmd=%s db=%s gdb=%s\n" "$*" "${DATABASE_URL:-}" "${GBRAIN_DATABASE_URL:-}" >> "' + callLog + '"',
        'if [ "$1" = "--version" ]; then echo "gbrain 0.18.2"; exit 0; fi',
        'if [ "$1" = "sources" ] && [ "$2" = "list" ]; then',
        "  printf '%s\n' '{\"sources\":[{\"id\":\"custom-artifacts-id\",\"local_path\":\"" + worktree + "\",\"page_count\":3}]}'",
        "  exit 0",
        "fi",
        'if [ "$1" = "sync" ] && [ "$2" = "--help" ]; then echo "Usage: gbrain sync [--source <id>]"; exit 0; fi',
        'if [ "$1" = "sync" ]; then exit 0; fi',
        "exit 1",
        "",
      ].join("\n"),
      "utf-8",
    );
    chmodSync(shim, 0o755);

    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HOME: home,
      USER: "alice",
      GSTACK_HOME: gstackHome,
      GSTACK_BRAIN_WORKTREE: worktree,
      GBRAIN_HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
      PATH: fakeBin + ":" + (process.env.PATH || ""),
    };

    expect(spawnSync("git", ["init", "--bare", "-q", "-b", "main", remoteGit], { env, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-artifacts-init"), ["--remote", remoteGit], { env, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync("git", ["-C", gstackHome, "worktree", "add", "--detach", worktree, "HEAD"], { env, timeout: 15_000 }).status).toBe(0);

    const plan = join(gstackHome, "projects", "demo", "ceo-plans", "adv.md");
    mkdirSync(dirname(plan), { recursive: true });
    writeFileSync(plan, "# Advance sync\n", "utf-8");
    expect(spawnSync("git", ["-C", gstackHome, "add", "-f", "projects/demo/ceo-plans/adv.md"], { env, timeout: 10_000 }).status).toBe(0);
    expect(spawnSync("git", ["-C", gstackHome, "commit", "-q", "-m", "advance commit"], { env, timeout: 10_000 }).status).toBe(0);

    const res = spawnSync(
      join(BIN_DIR, "gstack-gbrain-source-wireup"),
      ["--advance-only", "--sync", "--database-url", targetUrl, "--source-id", "custom-artifacts-id"],
      { env, encoding: "utf-8", timeout: 30_000 },
    );
    expect(res.status).toBe(0);

    const lines = readFileSync(callLog, "utf-8").trim().split("\n");
    expect(lines.some((l) => l.includes("cmd=sync --source custom-artifacts-id"))).toBe(true);
    for (const line of lines) {
      expect(line).toContain("db=" + targetUrl);
      expect(line).toContain("gdb=" + targetUrl);
    }
  }, 30_000);
});
