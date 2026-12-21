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
import { renderDecisionLogBody, renderPageBody } from "../bin/gstack-memory-ingest";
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

const FAKE_GBRAIN_IMPL = [
  'import fs from "node:fs";',
  'import path from "node:path";',
  '',
  'const STATE = process.env.FAKE_GBRAIN_STATE;',
  'const load = () => JSON.parse(fs.readFileSync(STATE, "utf-8"));',
  'const save = (s) => fs.writeFileSync(STATE, JSON.stringify(s, null, 2), "utf-8");',
  '',
  '// Mirrors garrytan/gbrain src/cli/flag-validation.ts + operation-manifest.generated.ts:',
  '// --all-sources is NOT supported on search, get, query, list, put, sync, or import.',
  'const VALUE_FLAGS = new Set(["--source", "--source-id", "--source-ids", "--repo", "--path", "--name", "--limit", "--offset", "--match", "--cursor", "--mode", "--types", "--where", "--type", "--tag", "--updated-after", "--sort", "--slug-prefix", "--body"]);',
  'const ALLOWED_FLAGS = {',
  '  sources: new Set(["--json", "--path", "--federated", "--help"]),',
  '  put: new Set(["--source", "--source-id", "--force", "--json", "--explain", "--help", "--dry-run"]),',
  '  get: new Set(["--source", "--source-id", "--json", "--explain", "--help", "--dry-run", "--fuzzy", "--include-content", "--content-only", "--body"]),',
  '  search: new Set(["--source", "--source-id", "--source-ids", "--limit", "--offset", "--match", "--cursor", "--mode", "--types", "--where", "--json", "--explain", "--help", "--dry-run"]),',
  '  query: new Set(["--source", "--source-id", "--source-ids", "--limit", "--offset", "--types", "--where", "--json", "--explain", "--help", "--dry-run"]),',
  '  list: new Set(["--source", "--source-id", "--source-ids", "--type", "--tag", "--limit", "--offset", "--updated-after", "--sort", "--slug-prefix", "--json", "--explain", "--help", "--dry-run"]),',
  '  sync: new Set(["--source", "--source-id", "--repo", "--help", "--dry-run"]),',
  '  import: new Set(["--source", "--source-id", "--no-embed", "--json", "--help", "--dry-run"]),',
  '};',
  '',
  'function findUnknownFlag(cmd, subArgs) {',
  '  const allowed = ALLOWED_FLAGS[cmd];',
  '  if (!allowed) return null;',
  '  for (let i = 0; i < subArgs.length; i++) {',
  '    const a = subArgs[i];',
  '    if (a === "--") break;',
  '    if (!a.startsWith("--")) continue;',
  '    const eq = a.indexOf("=");',
  '    const bare = eq >= 0 ? a.slice(0, eq) : a;',
  '    if (!allowed.has(bare)) return bare;',
  '    if (eq < 0 && VALUE_FLAGS.has(bare)) i++;',
  '  }',
  '  return null;',
  '}',
  '',
  'function findDotSource(startDir) {',
  '  let cur = path.resolve(startDir);',
  '  while (true) {',
  '    const f = path.join(cur, ".gbrain-source");',
  '    if (fs.existsSync(f)) {',
  '      const v = fs.readFileSync(f, "utf-8").trim();',
  '      if (v) return v;',
  '    }',
  '    const parent = path.dirname(cur);',
  '    if (parent === cur) return null;',
  '    cur = parent;',
  '  }',
  '}',
  '',
  'function walkMd(root, base = root, out = []) {',
  '  if (!fs.existsSync(root)) return out;',
  '  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {',
  '    if (ent.name === ".git") continue;',
  '    const full = path.join(root, ent.name);',
  '    if (ent.isDirectory()) walkMd(full, base, out);',
  '    else if (ent.isFile() && ent.name.endsWith(".md")) {',
  '      const rel = path.relative(base, full).split(path.sep).join("/");',
  '      out.push({ full, rel, slug: rel.replace(/\\.md$/i, "").toLowerCase() });',
  '    }',
  '  }',
  '  return out;',
  '}',
  '',
  'function flagVal(args, names) {',
  '  for (let i = 0; i < args.length; i++) {',
  '    if (names.includes(args[i]) && i + 1 < args.length) return args[i + 1];',
  '  }',
  '  return null;',
  '}',
  '',
  'function positional(args, start = 1) {',
  '  const out = [];',
  '  for (let i = start; i < args.length; i++) {',
  '    if (args[i] === "--") break;',
  '    if (VALUE_FLAGS.has(args[i])) { i++; continue; }',
  '    if (args[i].startsWith("-")) continue;',
  '    out.push(args[i]);',
  '  }',
  '  return out;',
  '}',
  '',
  'function updateCounts(state) {',
  '  for (const src of state.sources) {',
  '    src.page_count = Object.keys(state.pages[src.id] || {}).length;',
  '  }',
  '}',
  '',
  'const args = process.argv.slice(2);',
  'const state = load();',
  'state.calls.push({ cwd: process.cwd(), args });',
  'save(state);',
  '',
  'const cmd = args[0] || "";',
  'const unknownFlag = findUnknownFlag(cmd, args.slice(1));',
  'if (unknownFlag) {',
  '  console.error("Unknown flag " + JSON.stringify(unknownFlag) + " for gbrain " + cmd);',
  '  process.exit(1);',
  '}',
  'const explicitSource = flagVal(args, ["--source", "--source-id"]);',
  'const dotSource = findDotSource(process.cwd());',
  '',
  'if (cmd === "--version") {',
  '  console.log("gbrain 0.48.5");',
  '  process.exit(0);',
  '}',
  'if (cmd === "--help") {',
  '  console.log("  import <dir>\\n  sync\\n  put\\n  get\\n  search\\n  query\\n  list");',
  '  process.exit(0);',
  '}',
  'if (cmd === "sources" && args[1] === "list") {',
  '  updateCounts(state);',
  '  save(state);',
  '  console.log(JSON.stringify({ sources: state.sources }));',
  '  process.exit(0);',
  '}',
  'if (cmd === "sources" && args[1] === "add") {',
  '  const id = args[2];',
  '  const local_path = flagVal(args, ["--path"]);',
  '  const federated = args.includes("--federated");',
  '  if (!state.sources.some((s) => s.id === id)) {',
  '    state.sources.push({ id, local_path, federated, page_count: 0 });',
  '  }',
  '  updateCounts(state);',
  '  save(state);',
  '  console.log(JSON.stringify({ id, local_path, federated }));',
  '  process.exit(0);',
  '}',
  'if (cmd === "put") {',
  '  const slug = positional(args)[0];',
  '  if (!slug) process.exit(1);',
  '  const target = explicitSource || process.env.GBRAIN_SOURCE || dotSource || "default";',
  '  const body = fs.readFileSync(0, "utf-8");',
  '  state.pages[target] ||= {};',
  '  state.pages[target][slug.toLowerCase()] = body;',
  '  updateCounts(state);',
  '  save(state);',
  '  console.log("Saved " + slug + " to " + target);',
  '  process.exit(0);',
  '}',
  'if (cmd === "get") {',
  '  const slug = (positional(args)[0] || "").toLowerCase();',
  '  const asJson = args.includes("--json");',
  '  let scope;',
  '  if (explicitSource === "__all__") scope = state.sources.map((s) => s.id);',
  '  else if (explicitSource) scope = [explicitSource];',
  '  else if (process.env.GBRAIN_SOURCE === "__all__") scope = state.sources.map((s) => s.id);',
  '  else if (process.env.GBRAIN_SOURCE || dotSource) scope = [process.env.GBRAIN_SOURCE || dotSource];',
  '  else scope = state.sources.filter((s) => s.federated).map((s) => s.id);',
  '  for (const sid of scope) {',
  '    const body = (state.pages[sid] || {})[slug];',
  '    if (body !== undefined) {',
  '      if (asJson) console.log(JSON.stringify({ slug, source_id: sid, compiled_truth: body, content: body }));',
  '      else process.stdout.write(body);',
  '      process.exit(0);',
  '    }',
  '  }',
  '  console.error("Page not found: " + slug);',
  '  process.exit(1);',
  '}',
  'if (cmd === "sync" && args.includes("--help")) { console.log("Usage: gbrain sync [--source <id>] [--repo <path>]"); process.exit(0); }',
  'if (cmd === "sync") {',
  '  const sid = explicitSource || process.env.GBRAIN_SOURCE || dotSource || "default";',
  '  const src = state.sources.find((s) => s.id === sid);',
  '  if (!src || !src.local_path) {',
  '    console.error("Unknown sync source: " + sid);',
  '    process.exit(1);',
  '  }',
  '  state.pages[sid] ||= {};',
  '  let imported = 0;',
  '  for (const f of walkMd(src.local_path)) {',
  '    state.pages[sid][f.slug] = fs.readFileSync(f.full, "utf-8");',
  '    imported++;',
  '  }',
  '  updateCounts(state);',
  '  save(state);',
  '  console.log(imported + " pages imported");',
  '  process.exit(0);',
  '}',
  'if (cmd === "import") {',
  '  const dir = positional(args)[0];',
  '  const target = explicitSource || process.env.GBRAIN_SOURCE || dotSource || "default";',
  '  if (!dir || !fs.existsSync(dir)) process.exit(1);',
  '  state.pages[target] ||= {};',
  '  let imported = 0;',
  '  for (const f of walkMd(dir)) {',
  '    state.pages[target][f.slug] = fs.readFileSync(f.full, "utf-8");',
  '    imported++;',
  '  }',
  '  updateCounts(state);',
  '  save(state);',
  '  console.log(JSON.stringify({ status: "success", source_id: target, imported, skipped: 0, errors: 0, total_files: imported }));',
  '  process.exit(0);',
  '}',
  'if (cmd === "search" || cmd === "query") {',
  '  const q = (positional(args)[0] || "").toLowerCase();',
  '  let scope;',
  '  if (explicitSource === "__all__") scope = state.sources.map((s) => s.id);',
  '  else if (explicitSource) scope = [explicitSource];',
  '  else if (process.env.GBRAIN_SOURCE === "__all__") scope = state.sources.map((s) => s.id);',
  '  else if (process.env.GBRAIN_SOURCE || dotSource) scope = [process.env.GBRAIN_SOURCE || dotSource];',
  '  else scope = state.sources.filter((s) => s.federated).map((s) => s.id);',
  '  const hits = [];',
  '  for (const sid of scope) {',
  '    for (const [slug, body] of Object.entries(state.pages[sid] || {})) {',
  '      if (body.toLowerCase().includes(q) || slug.toLowerCase().includes(q)) {',
  '        const line = body.split("\\n").find((l) => l.toLowerCase().includes(q)) || slug;',
  '        hits.push("[0.95] " + slug + " -- " + line.trim().slice(0, 120));',
  '      }',
  '    }',
  '  }',
  '  if (hits.length === 0) console.log("No results.");',
  '  else console.log(hits.join("\\n"));',
  '  process.exit(0);',
  '}',
  'if (cmd === "list") {',
  '  const asJson = args.includes("--json");',
  '  let scope;',
  '  if (explicitSource === "__all__") scope = state.sources.map((s) => s.id);',
  '  else if (explicitSource) scope = [explicitSource];',
  '  else if (process.env.GBRAIN_SOURCE === "__all__") scope = state.sources.map((s) => s.id);',
  '  else if (process.env.GBRAIN_SOURCE || dotSource) scope = [process.env.GBRAIN_SOURCE || dotSource];',
  '  else scope = state.sources.filter((s) => s.federated).map((s) => s.id);',
  '  const rows = [];',
  '  for (const sid of scope) {',
  '    for (const [slug, body] of Object.entries(state.pages[sid] || {})) {',
  '      rows.push({ slug, source_id: sid, title: slug, type: "page", body });',
  '    }',
  '  }',
  '  if (asJson) console.log(JSON.stringify({ pages: rows.map(({ slug, source_id, title, type }) => ({ slug, source_id, title, type })) }));',
  '  else console.log(rows.map((r) => r.slug + "\\t" + r.type + "\\t" + r.title).join("\\n"));',
  '  process.exit(0);',
  '}',
  'process.exit(1);',
].join("\n");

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

  it("generateGBrainContextLoad and docs/gbrain-write-surfaces.md use --source __all__ / --source default and never unsupported --all-sources", () => {
    const out = generateGBrainContextLoad(buildCtx("plan-ceo-review"));
    expect(out).toContain('gbrain search "<keywords>" --source __all__');
    expect(out).toContain('gbrain get "<slug>" --source __all__');
    expect(out).not.toContain("--all-sources");

    const doc = readFileSync(join(REPO_ROOT, "docs", "gbrain-write-surfaces.md"), "utf-8");
    expect(doc).not.toContain("--all-sources");
    expect(doc).toContain('gbrain search "<keyword1 keyword2>" --source __all__');
    expect(doc).toContain('gbrain get "<slug>" --source __all__');
    expect(doc).toContain('gbrain search "<entity name>" --source __all__');
    expect(doc).toContain('gbrain get "<prefix>/<slug>" --source default');
    expect(doc).toContain('gbrain search "<slug fragment>" --source default');
    expect(doc).toContain('gbrain get "entities/<person>" --source default');
  });

  it.skipIf(IS_WIN)("commands emitted by generateGBrainContextLoad succeed from a .gbrain-source pinned repo against strict flag validation", () => {
    const root = makeTempDir("gstack-flag-val-");
    const fakeBin = join(root, "fake-bin");
    const stateFile = join(root, "gbrain-state.json");
    const repoDir = join(root, "pinned-repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, ".gbrain-source"), "acme-code\n", "utf-8");
    installStatefulFakeGbrain(fakeBin, stateFile, [
      { id: "acme-code", local_path: repoDir, federated: false },
      { id: "default", local_path: null, federated: true },
    ]);
    const env = {
      ...process.env,
      PATH: fakeBin + ":" + (process.env.PATH || ""),
      FAKE_GBRAIN_STATE: stateFile,
    };

    const put = spawnSync("gbrain", ["put", "ceo-plans/flag-check", "--source", "default"], {
      cwd: repoDir,
      input: "---\ntitle: Flag Check\n---\nFLAG_VALIDATION_SENTINEL\n",
      encoding: "utf-8",
      env,
      timeout: 15_000,
    });
    expect(put.status).toBe(0);

    // Parse the exact gbrain search / get invocations emitted by production generateGBrainContextLoad.
    const emitted = generateGBrainContextLoad(buildCtx("plan-ceo-review"));
    const searchMatch = /`gbrain (search "[^"]+"[^`]*)`/.exec(emitted);
    const getMatch = /`gbrain (get "[^"]+"[^`]*)`/.exec(emitted);
    expect(searchMatch).not.toBeNull();
    expect(getMatch).not.toBeNull();

    const tokenize = (cmd: string, replacement: string) =>
      cmd
        .replace(/<keywords>|<slug>/g, replacement)
        .match(/"[^"]*"|\S+/g)!
        .map((t) => t.replace(/^"|"$/g, ""));

    const emittedSearch = spawnSync("gbrain", tokenize(searchMatch![1], "FLAG_VALIDATION_SENTINEL"), {
      cwd: repoDir,
      encoding: "utf-8",
      env,
      timeout: 15_000,
    });
    expect(emittedSearch.status).toBe(0);
    expect(emittedSearch.stdout).toContain("FLAG_VALIDATION_SENTINEL");

    const emittedGet = spawnSync("gbrain", tokenize(getMatch![1], "ceo-plans/flag-check"), {
      cwd: repoDir,
      encoding: "utf-8",
      env,
      timeout: 15_000,
    });
    expect(emittedGet.status).toBe(0);
    expect(emittedGet.stdout).toContain("FLAG_VALIDATION_SENTINEL");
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
        const search = spawnSync("gbrain", ["search", sentinel, "--source", "__all__"], {
          cwd: dir,
          encoding: "utf-8",
          env,
          timeout: 15_000,
        });
        expect(search.status).toBe(0);
        expect(search.stdout).toContain(sentinel);
      }
    }

    // Real gbrain rejects --all-sources pre-dispatch on search/get/query/list.
    for (const badArgs of [
      ["search", S1_PUT, "--all-sources"],
      ["get", "ceo-plans/widget-launch", "--all-sources"],
      ["query", S1_PUT, "--all-sources"],
      ["list", "--all-sources"],
    ]) {
      const bad = spawnSync("gbrain", badArgs, { cwd: pinnedRepo, encoding: "utf-8", env, timeout: 15_000 });
      expect(bad.status).not.toBe(0);
      expect(bad.stderr).toContain("--all-sources");
    }

    // Bare search inside a .gbrain-source pinned repo stays scoped to the code source (0 memory hits).
    const barePinned = spawnSync("gbrain", ["search", S1_PUT], { cwd: pinnedRepo, encoding: "utf-8", env, timeout: 15_000 });
    expect(barePinned.status).toBe(0);
    expect(barePinned.stdout).not.toContain(S1_PUT);

    // Save Results read-back via --source default AND Brain Context Load read via --source __all__ both succeed.
    const readBackDefault = spawnSync("gbrain", ["get", "ceo-plans/widget-launch", "--source", "default"], {
      cwd: pinnedRepo,
      encoding: "utf-8",
      env,
      timeout: 15_000,
    });
    expect(readBackDefault.status).toBe(0);
    expect(readBackDefault.stdout).toContain(S1_PUT);

    const artSlug = Object.keys(afterState.pages["gstack-artifacts-alice"] || {}).find((s) => s.includes("ceo-plans/"))!;
    expect(artSlug).toBeDefined();
    const readBackFederated = spawnSync("gbrain", ["get", artSlug, "--source", "__all__"], {
      cwd: pinnedRepo,
      encoding: "utf-8",
      env,
      timeout: 15_000,
    });
    expect(readBackFederated.status).toBe(0);
    expect(readBackFederated.stdout).toContain(S2_CEO);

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
  it.skipIf(IS_WIN)("sync_advanced_brain_worktree preserves GBRAIN_DATABASE_URL while isolating ambient DATABASE_URL", () => {
    const root = makeTempDir("gstack-pg-empty-iso-");
    const home = join(root, "home");
    const gstackHome = join(home, ".gstack");
    const gbrainDir = join(home, ".gbrain");
    const worktree = join(home, ".gstack-brain-worktree");
    const remoteGit = join(root, "gstack-artifacts-alice.git");
    const fakeBin = join(root, "fake-bin");
    const callLog = join(root, "gbrain-calls.log");
    const configBrainUrl = "postgresql://localhost:5436/config_brain";
    const envBrainUrl = "postgresql://localhost:5437/override_brain";
    const wrongAppUrl = "postgresql://localhost:5438/wrong_app";

    mkdirSync(gstackHome, { recursive: true });
    mkdirSync(gbrainDir, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Alice\n\temail = alice@example.com\n", "utf-8");

    const shim = join(fakeBin, "gbrain");
    writeFileSync(
      shim,
      [
        "#!/usr/bin/env bash",
        'printf "cmd=%s db=%s gdb=%s\\n" "$*" "${DATABASE_URL:-}" "${GBRAIN_DATABASE_URL:-}" >> "' + callLog + '"',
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

    const baseEnv: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HOME: home,
      USER: "alice",
      GSTACK_HOME: gstackHome,
      GSTACK_BRAIN_WORKTREE: worktree,
      GBRAIN_HOME: home,
      DATABASE_URL: wrongAppUrl,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
      PATH: fakeBin + ":" + (process.env.PATH || ""),
    };
    delete baseEnv.GBRAIN_DATABASE_URL;

    expect(spawnSync("git", ["init", "--bare", "-q", "-b", "main", remoteGit], { env: baseEnv, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-artifacts-init"), ["--remote", remoteGit], { env: baseEnv, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-config"), ["set", "artifacts_sync_mode", "full"], { env: baseEnv, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync("git", ["-C", gstackHome, "worktree", "add", "--detach", worktree, "HEAD"], { env: baseEnv, timeout: 15_000 }).status).toBe(0);

    const plan = join(gstackHome, "projects", "demo", "ceo-plans", "pg1.md");
    mkdirSync(dirname(plan), { recursive: true });

    // 1. Postgres config.json + explicit GBRAIN_DATABASE_URL: drain targets GBRAIN_DATABASE_URL (matching wireup & buildGbrainEnv).
    writeFileSync(join(gbrainDir, "config.json"), JSON.stringify({ database_url: configBrainUrl }), "utf-8");
    writeFileSync(plan, "# PG1 override\n", "utf-8");
    const envWithOverride = { ...baseEnv, GBRAIN_DATABASE_URL: envBrainUrl };
    expect(spawnSync(join(BIN_DIR, "gstack-brain-enqueue"), ["projects/demo/ceo-plans/pg1.md"], { env: envWithOverride, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-brain-sync"), ["--once"], { env: envWithOverride, encoding: "utf-8", timeout: 30_000 }).status).toBe(0);

    const pgOverrideLines = readFileSync(callLog, "utf-8").trim().split("\n");
    expect(pgOverrideLines.some((l) => l.includes("cmd=sync --source gstack-artifacts-alice"))).toBe(true);
    for (const line of pgOverrideLines) {
      expect(line).not.toContain("wrong_app");
      expect(line).not.toContain("config_brain");
      expect(line).toContain("db=" + envBrainUrl);
      expect(line).toContain("gdb=" + envBrainUrl);
    }

    // 2. Missing config.json + explicit GBRAIN_DATABASE_URL: drain still targets GBRAIN_DATABASE_URL (never drops to empty URL).
    writeFileSync(callLog, "", "utf-8");
    rmSync(join(gbrainDir, "config.json"), { force: true });
    writeFileSync(plan, "# PG2 missing config with override\n", "utf-8");
    expect(spawnSync(join(BIN_DIR, "gstack-brain-enqueue"), ["projects/demo/ceo-plans/pg1.md"], { env: envWithOverride, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-brain-sync"), ["--once"], { env: envWithOverride, encoding: "utf-8", timeout: 30_000 }).status).toBe(0);

    const missingCfgLines = readFileSync(callLog, "utf-8").trim().split("\n");
    expect(missingCfgLines.some((l) => l.includes("cmd=sync --source gstack-artifacts-alice"))).toBe(true);
    for (const line of missingCfgLines) {
      expect(line).not.toContain("wrong_app");
      expect(line).toContain("db=" + envBrainUrl);
      expect(line).toContain("gdb=" + envBrainUrl);
    }

    // 3. Postgres config.json without GBRAIN_DATABASE_URL: ambient app DATABASE_URL is overridden by config_brain.
    writeFileSync(callLog, "", "utf-8");
    writeFileSync(join(gbrainDir, "config.json"), JSON.stringify({ database_url: configBrainUrl }), "utf-8");
    writeFileSync(plan, "# PG3 config fallback\n", "utf-8");
    expect(spawnSync(join(BIN_DIR, "gstack-brain-enqueue"), ["projects/demo/ceo-plans/pg1.md"], { env: baseEnv, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-brain-sync"), ["--once"], { env: baseEnv, encoding: "utf-8", timeout: 30_000 }).status).toBe(0);

    const pgConfigLines = readFileSync(callLog, "utf-8").trim().split("\n");
    expect(pgConfigLines.some((l) => l.includes("cmd=sync --source gstack-artifacts-alice"))).toBe(true);
    for (const line of pgConfigLines) {
      expect(line).not.toContain("wrong_app");
      expect(line).toContain("db=" + configBrainUrl);
      expect(line).toMatch(/gdb=$/);
    }

    // 4. Empty {} config.json without GBRAIN_DATABASE_URL: ambient app DATABASE_URL stays blank.
    writeFileSync(callLog, "", "utf-8");
    writeFileSync(join(gbrainDir, "config.json"), "{}", "utf-8");
    writeFileSync(plan, "# PG4 empty config no override\n", "utf-8");
    expect(spawnSync(join(BIN_DIR, "gstack-brain-enqueue"), ["projects/demo/ceo-plans/pg1.md"], { env: baseEnv, timeout: 15_000 }).status).toBe(0);
    expect(spawnSync(join(BIN_DIR, "gstack-brain-sync"), ["--once"], { env: baseEnv, encoding: "utf-8", timeout: 30_000 }).status).toBe(0);

    const emptyLines = readFileSync(callLog, "utf-8").trim().split("\n");
    expect(emptyLines.some((l) => l.includes("cmd=sync --source gstack-artifacts-alice"))).toBe(true);
    for (const line of emptyLines) {
      expect(line).not.toContain("wrong_app");
      expect(line).toContain("db= gdb=");
    }
  }, 30_000);

  it.skipIf(IS_WIN)("does not re-sync or emit duplicate egress receipts when worktree lags behind state-root HEAD", () => {
    const root = makeTempDir("gstack-lag-idempotent-");
    const home = join(root, "home");
    const gstackHome = join(home, ".gstack");
    const gbrainDir = join(home, ".gbrain");
    const worktree = join(home, ".gstack-brain-worktree");
    const remoteGit = join(root, "gstack-artifacts-alice.git");
    const fakeBin = join(root, "fake-bin");
    const syncCallsLog = join(root, "sync-calls.log");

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
        'if [ "$1" = "--version" ]; then echo "gbrain 0.18.2"; exit 0; fi',
        'if [ "$1" = "sources" ] && [ "$2" = "list" ]; then',
        "  printf '%s\\n' '{\"sources\":[{\"id\":\"gstack-artifacts-alice\",\"local_path\":\"" + worktree + "\",\"page_count\":5}]}'",
        "  exit 0",
        "fi",
        'if [ "$1" = "sync" ] && [ "$2" = "--help" ]; then echo "Usage: gbrain sync [--source <id>]"; exit 0; fi',
        'if [ "$1" = "sync" ]; then echo "gbrain $*" >> "' + syncCallsLog + '"; exit 0; fi',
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

    const headA = spawnSync("git", ["-C", worktree, "rev-parse", "HEAD"], { env, encoding: "utf-8", timeout: 10_000 }).stdout.trim();
    const plan = join(gstackHome, "projects", "demo", "ceo-plans", "ahead.md");
    mkdirSync(dirname(plan), { recursive: true });
    writeFileSync(plan, "# State root ahead of worktree\n", "utf-8");
    expect(spawnSync("git", ["-C", gstackHome, "add", "-f", "projects/demo/ceo-plans/ahead.md"], { env, timeout: 10_000 }).status).toBe(0);
    expect(spawnSync("git", ["-C", gstackHome, "commit", "-q", "-m", "commit B ahead"], { env, timeout: 10_000 }).status).toBe(0);
    expect(spawnSync("git", ["-C", gstackHome, "push", "-q", "origin", "HEAD"], { env, timeout: 15_000 }).status).toBe(0);
    const headB = spawnSync("git", ["-C", gstackHome, "rev-parse", "HEAD"], { env, encoding: "utf-8", timeout: 10_000 }).stdout.trim();
    expect(headB).not.toBe(headA);

    // Hold worktree advance (24h throttle) so worktree stays at A while state root is at B.
    writeFileSync(join(gstackHome, ".brain-worktree-last-advance"), String(Math.floor(Date.now() / 1000)), "utf-8");
    writeFileSync(join(gstackHome, ".brain-sync-indexed-head"), "pending\n", "utf-8");
    writeFileSync(syncCallsLog, "", "utf-8");

    for (let i = 0; i < 3; i++) {
      const r = spawnSync(
        "bun",
        [...bunIsolationArgs(), join(BIN_DIR, "gstack-gbrain-sync.ts"), "--incremental", "--no-code", "--no-memory", "--no-embed", "--quiet"],
        { env, encoding: "utf-8", timeout: 30_000 },
      );
      expect(r.status).toBe(0);
    }

    const callsWhileHeld = readFileSync(syncCallsLog, "utf-8").trim().split("\n").filter(Boolean);
    expect(callsWhileHeld).toEqual(["gbrain sync --source gstack-artifacts-alice"]);
    expect(readFileSync(join(gstackHome, ".brain-sync-indexed-head"), "utf-8").trim()).toBe(headA);

    const receiptPath = join(gstackHome, "security", "egress.jsonl");
    const receiptLines = existsSync(receiptPath)
      ? readFileSync(receiptPath, "utf-8").trim().split("\n").filter((l) => l.includes("curated-artifacts-sync"))
      : [];
    expect(receiptLines).toHaveLength(1);

    // Once the worktree advances from A to B, the next idle run detects A !== B, syncs once, and stamps B.
    expect(spawnSync("git", ["-C", worktree, "checkout", "-q", "--detach", headB], { env, timeout: 10_000 }).status).toBe(0);
    for (let i = 0; i < 2; i++) {
      const r = spawnSync(
        "bun",
        [...bunIsolationArgs(), join(BIN_DIR, "gstack-gbrain-sync.ts"), "--incremental", "--no-code", "--no-memory", "--no-embed", "--quiet"],
        { env, encoding: "utf-8", timeout: 30_000 },
      );
      expect(r.status).toBe(0);
    }

    const callsAfterAdvance = readFileSync(syncCallsLog, "utf-8").trim().split("\n").filter(Boolean);
    expect(callsAfterAdvance).toEqual([
      "gbrain sync --source gstack-artifacts-alice",
      "gbrain sync --source gstack-artifacts-alice",
    ]);
    expect(readFileSync(join(gstackHome, ".brain-sync-indexed-head"), "utf-8").trim()).toBe(headB);
    const receiptsAfterAdvance = readFileSync(receiptPath, "utf-8")
      .trim()
      .split("\n")
      .filter((l) => l.includes("curated-artifacts-sync"));
    expect(receiptsAfterAdvance).toHaveLength(2);
  }, 30_000);

  it("renderPageBody enforces gstack-owned type and tags against overriding checkpoint frontmatter while preserving legitimate fields", () => {
    const parseFm = (rendered: string) => {
      const m = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(rendered);
      expect(m).not.toBeNull();
      const fmRaw = m![1];
      return { fmRaw, parsed: Bun.YAML.parse(fmRaw) as Record<string, unknown> };
    };

    const basePage = {
      slug: "checkpoints/acme-app/2026-12-20-wip",
      title: "checkpoint — acme-app — 2026-12-20 — 2026-12-20-wip",
      type: "checkpoint" as const,
      tags: ["checkpoint", "repo:acme-app", "date:2026-12-20"],
      source_path: "/tmp/2026-12-20-wip.md",
      git_remote: "acme-app",
      size_bytes: 120,
      content_sha256: "abc123",
    };

    // Negative cases: checkpoint frontmatter attempts to clobber type/tags via flow, block, zero-indent, quoted, or block-scalar YAML.
    const overrideCases = [
      '---\ntitle: "WIP widget"\ntype: decision\ntags: []\nstatus: in-progress\nbranch: main\n---\n\n# Body\n',
      '---\ntitle: "WIP widget"\ntype: "decision"\ntags:\n  - decision\n  - repo:other-repo\nstatus: in-progress\nbranch: main\n---\n\n# Body\n',
      '---\ntitle: "WIP widget"\ntags:\n- decision\n- spoofed\ntype: >-\n  decision\nstatus: in-progress\nbranch: main\n---\n\n# Body\n',
      '---\ntitle: "WIP widget"\n"type": decision\n\'tags\': [\n  "decision",\n  "spoofed"\n]\nstatus: in-progress\nbranch: main\n---\n\n# Body\n',
      '---\ntitle: "WIP widget"\ntags: [don\'t-merge, owner\'s-note, my "quoted" tag]\ntype: decision\nstatus: in-progress\nbranch: main\n---\n\n# Body\n',
      '---\ntitle: "WIP widget"\ntags:\n# col-0 comment before indentless list\n- old\n- spoofed\nstatus: in-progress\nbranch: main\n---\n\n# Body\n',
      '---\ntitle: "WIP widget"\ntags:\n  - decision\n# col-0 mid-list comment\n  - other\n# comment for status\nstatus: in-progress\nbranch: main\n---\n\n# Body\n',
      '---\ntitle: "WIP widget"\ntags:\n  [\n    decision,\n    spoofed\n]\nstatus: in-progress\nbranch: main\n---\n\n# Body\n',
    ];

    for (const rawBody of overrideCases) {
      const rendered = renderPageBody({ ...basePage, body: rawBody });
      const { fmRaw, parsed } = parseFm(rendered);
      expect((fmRaw.match(/^(?:type|"type"|\'type\')\s*:/gm) || []).length).toBe(1);
      expect((fmRaw.match(/^(?:tags|"tags"|\'tags\')\s*:/gm) || []).length).toBe(1);
      expect(parsed.type).toBe("checkpoint");
      expect(parsed.tags).toEqual(["checkpoint", "repo:acme-app", "date:2026-12-20"]);
      expect(parsed.title).toBe("WIP widget");
      expect(parsed.status).toBe("in-progress");
      expect(parsed.branch).toBe("main");
      expect(rendered).toContain("# Body");
    }

    // Positive case: legitimate fields including nested type/tags under another mapping stay intact.
    const nestedBody = [
      "---",
      'title: "Nested metadata checkpoint"',
      "status: in-progress",
      "branch: feat/nested",
      "meta:",
      "  type: custom-inner",
      "  tags:",
      "    - keep-inner",
      "---",
      "",
      "# Nested Body",
      "",
    ].join("\n");
    const nestedRendered = renderPageBody({ ...basePage, body: nestedBody });
    const { parsed: nestedParsed } = parseFm(nestedRendered);
    expect(nestedParsed.type).toBe("checkpoint");
    expect(nestedParsed.tags).toEqual(["checkpoint", "repo:acme-app", "date:2026-12-20"]);
    expect(nestedParsed.title).toBe("Nested metadata checkpoint");
    expect(nestedParsed.status).toBe("in-progress");
    expect(nestedParsed.branch).toBe("feat/nested");
    expect(nestedParsed.meta).toEqual({ type: "custom-inner", tags: ["keep-inner"] });

    // Only-owned-keys & CRLF frontmatter: injects missing title, overwrites type/tags, and never leaves leading blank lines.
    const onlyOwnedRendered = renderPageBody({
      ...basePage,
      body: "---\r\ntype: decision\r\ntags: []\r\n---\r\n\r\n# Body\r\n",
    });
    expect(onlyOwnedRendered.startsWith("---\n\n")).toBe(false);
    const { parsed: onlyOwnedParsed } = parseFm(onlyOwnedRendered);
    expect(onlyOwnedParsed.title).toBe(basePage.title);
    expect(onlyOwnedParsed.type).toBe("checkpoint");
    expect(onlyOwnedParsed.tags).toEqual(["checkpoint", "repo:acme-app", "date:2026-12-20"]);

    // Non-owned flow array containing a mid-token apostrophe BEFORE title/type/tags must not swallow title or duplicate it.
    const nonOwnedApostrophe = renderPageBody({
      ...basePage,
      body: [
        "---",
        "files_modified: [user's-notes.md, app.ts]",
        'title: "Preserved Title"',
        "type: decision",
        "status: in-progress",
        "---",
        "",
        "# Body",
        "",
      ].join("\n"),
    });
    const { fmRaw: nonOwnedFm, parsed: nonOwnedParsed } = parseFm(nonOwnedApostrophe);
    expect((nonOwnedFm.match(/^title\s*:/gm) || []).length).toBe(1);
    expect(nonOwnedParsed.title).toBe("Preserved Title");
    expect(nonOwnedParsed.type).toBe("checkpoint");
    expect(nonOwnedParsed.status).toBe("in-progress");
    expect(nonOwnedParsed.files_modified).toEqual(["user's-notes.md", "app.ts"]);
  });

  it("gstack-memory-ingest preserves gstack-owned checkpoint type and tags end to end when checkpoint frontmatter sets type: decision and tags: []", () => {
    const root = makeTempDir("gstack-ckpt-override-");
    const home = join(root, "home");
    const gstackHome = join(home, ".gstack");
    const gbrainDir = join(home, ".gbrain");
    const fakeBin = join(root, "fake-bin");
    const stateFile = join(root, "gbrain-state.json");
    const ckptDir = join(gstackHome, "projects", "acme-app", "checkpoints");

    mkdirSync(ckptDir, { recursive: true });
    mkdirSync(gbrainDir, { recursive: true });
    writeFileSync(join(gbrainDir, "config.json"), JSON.stringify({ engine: "pglite" }), "utf-8");
    writeFileSync(
      join(ckptDir, "2026-12-20-spoof.md"),
      [
        "---",
        'title: "WIP spoofed checkpoint"',
        "type: decision",
        "tags: []",
        "status: in-progress",
        "branch: main",
        "---",
        "",
        "CHECKPOINT_OVERRIDE_SENTINEL",
        "",
      ].join("\n"),
      "utf-8",
    );

    installStatefulFakeGbrain(fakeBin, stateFile, [{ id: "default", local_path: null, federated: true }]);
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HOME: home,
      GSTACK_HOME: gstackHome,
      GBRAIN_HOME: home,
      PATH: fakeBin + ":" + (process.env.PATH || ""),
      FAKE_GBRAIN_STATE: stateFile,
    };

    const run = spawnSync(
      "bun",
      [...bunIsolationArgs(), join(BIN_DIR, "gstack-memory-ingest.ts"), "--sources", "checkpoint", "--quiet"],
      { env, encoding: "utf-8", timeout: 30_000 },
    );
    expect(run.status).toBe(0);

    const pages = JSON.parse(readFileSync(stateFile, "utf-8")).pages.default as Record<string, string>;
    const ckptSlug = Object.keys(pages).find((s) => s.includes("checkpoints/acme-app/"))!;
    expect(ckptSlug).toBeDefined();
    const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(pages[ckptSlug]);
    expect(fmMatch).not.toBeNull();
    const parsed = Bun.YAML.parse(fmMatch![1]) as Record<string, unknown>;
    expect(parsed.type).toBe("checkpoint");
    expect(Array.isArray(parsed.tags)).toBe(true);
    expect(parsed.tags as string[]).toContain("checkpoint");
    expect(parsed.tags as string[]).toContain("repo:acme-app");
    expect((parsed.tags as string[]).some((t) => t.startsWith("date:"))).toBe(true);
    expect(parsed.status).toBe("in-progress");
    expect(parsed.branch).toBe("main");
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
