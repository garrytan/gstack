/**
 * Tests for $D OpenAI auth source reporting (#1278, closes #1248).
 *
 * Verifies that resolveApiKey + requireApiKey:
 *   - prefer ~/.gstack/openai.json over OPENAI_API_KEY
 *   - report when the env-var key matches a cwd .env / .env.local
 *   - never echo the key itself to stderr (only the source label)
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "fs";
import os from "os";
import * as path from "path";
import { pathToFileURL } from "node:url";
import { bunIsolationArgs } from "../../lib/bun-isolation";
import {
  describeApiKeySource,
  openaiUrl,
  requireApiKey,
  resolveApiKey,
  resolveApiKeyInfo,
  resolveGeminiKeyInfo,
  resolveProvider,
  saveApiKey,
} from "../src/auth";

let tmpDir: string;
let tmpHome: string;
let originalHome: string | undefined;
let originalUserProfile: string | undefined;
let originalKey: string | undefined;
let originalGeminiKey: string | undefined;
let originalDesignProvider: string | undefined;
let originalBaseUrl: string | undefined;
let originalNodeEnv: string | undefined;
let originalCwd: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-design-auth-"));
  tmpHome = path.join(tmpDir, "home");
  fs.mkdirSync(tmpHome, { recursive: true });

  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  originalKey = process.env.OPENAI_API_KEY;
  originalGeminiKey = process.env.GEMINI_API_KEY;
  originalDesignProvider = process.env.GSTACK_DESIGN_PROVIDER;
  originalBaseUrl = process.env.OPENAI_BASE_URL;
  originalNodeEnv = process.env.NODE_ENV;
  originalCwd = process.cwd();

  process.env.HOME = tmpHome;
  delete process.env.USERPROFILE;
  delete process.env.OPENAI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GSTACK_DESIGN_PROVIDER;
  delete process.env.OPENAI_BASE_URL;
  delete process.env.NODE_ENV;
  process.chdir(tmpDir);
});

afterEach(() => {
  process.chdir(originalCwd);
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = originalKey;
  if (originalGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = originalGeminiKey;
  if (originalDesignProvider === undefined) delete process.env.GSTACK_DESIGN_PROVIDER;
  else process.env.GSTACK_DESIGN_PROVIDER = originalDesignProvider;
  if (originalBaseUrl === undefined) delete process.env.OPENAI_BASE_URL;
  else process.env.OPENAI_BASE_URL = originalBaseUrl;
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("resolveApiKeyInfo", () => {
  test("uses ~/.gstack/openai.json before OPENAI_API_KEY", () => {
    saveApiKey("sk-config");
    process.env.OPENAI_API_KEY = "sk-env";

    const resolution = resolveApiKeyInfo();

    expect(resolution?.key).toBe("sk-config");
    expect(resolution?.source).toBe("config");
    expect(describeApiKeySource(resolution!)).toBe("~/.gstack/openai.json");
    expect(resolveApiKey()).toBe("sk-config");
  });

  test("uses OPENAI_API_KEY when no config file exists", () => {
    process.env.OPENAI_API_KEY = "sk-env";

    const resolution = resolveApiKeyInfo();

    expect(resolution?.key).toBe("sk-env");
    expect(resolution?.source).toBe("env");
    expect(resolution?.envFile).toBeUndefined();
    expect(describeApiKeySource(resolution!)).toBe("OPENAI_API_KEY environment variable");
  });

  test("reports when OPENAI_API_KEY matches current-directory .env", () => {
    fs.writeFileSync(path.join(tmpDir, ".env"), "OPENAI_API_KEY=sk-project\n");
    process.env.OPENAI_API_KEY = "sk-project";

    const resolution = resolveApiKeyInfo();

    expect(resolution?.key).toBe("sk-project");
    expect(resolution?.envFile).toBe(".env");
    expect(describeApiKeySource(resolution!)).toBe("OPENAI_API_KEY environment variable (matches .env in current directory)");
    expect(resolution?.warning).toContain("may bill that project's OpenAI account");
  });

  test("detects quoted and exported env-file values", () => {
    fs.writeFileSync(path.join(tmpDir, ".env.local"), "export OPENAI_API_KEY=\"sk-local\"\n");
    process.env.OPENAI_API_KEY = "sk-local";

    const resolution = resolveApiKeyInfo();

    expect(resolution?.envFile).toBe(".env.local");
    expect(resolution?.warning).toContain(".env.local");
  });

  test("does not claim env-file source when values differ", () => {
    fs.writeFileSync(path.join(tmpDir, ".env"), "OPENAI_API_KEY=sk-other\n");
    process.env.OPENAI_API_KEY = "sk-shell";

    const resolution = resolveApiKeyInfo();

    expect(resolution?.key).toBe("sk-shell");
    expect(resolution?.envFile).toBeUndefined();
    expect(resolution?.warning).toBeUndefined();
  });
});

describe("saveApiKey", () => {
  test("stores the key file owner-only, even under a permissive umask", () => {
    // The OpenAI key file must never be group/other-readable. saveApiKey now
    // creates it with mode 0600 up front (matching session.ts / #859) instead
    // of writing at the default umask and tightening afterwards, so the key is
    // not briefly world-readable in the write-then-chmod window (CWE-377/367).
    const prevUmask = process.umask(0o000);
    try {
      saveApiKey("sk-secret-value");
    } finally {
      process.umask(prevUmask);
    }

    const keyPath = path.join(tmpHome, ".gstack", "openai.json");
    const mode = fs.statSync(keyPath).mode & 0o777;
    expect(mode).toBe(0o600);
    // No group/other read/write/exec bits.
    expect(mode & 0o077).toBe(0);
  });
});

describe("openaiUrl", () => {
  test("defaults to OpenAI; a blank OPENAI_BASE_URL is unset", () => {
    expect(openaiUrl("responses")).toBe("https://api.openai.com/v1/responses");
    process.env.OPENAI_BASE_URL = "   ";
    expect(openaiUrl("chat/completions")).toBe("https://api.openai.com/v1/chat/completions");
  });

  test("uses a trimmed OPENAI_BASE_URL without duplicate slashes", () => {
    process.env.OPENAI_BASE_URL = "  https://gateway.example/openai/v1///  ";
    expect(openaiUrl("responses")).toBe("https://gateway.example/openai/v1/responses");
  });

  test("no design source outside auth.ts hardcodes an OpenAI API URL", () => {
    const designDir = path.resolve(import.meta.dir, "..");
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) return e.name === "test" || e.name === "node_modules" || e.name === "dist" ? [] : walk(p);
        return /\.[cm]?[jt]s$/.test(e.name) ? [p] : [];
      });
    const hardcoded = walk(designDir)
      .filter((p) => p !== path.join(designDir, "src", "auth.ts"))
      .filter((p) => fs.readFileSync(p, "utf-8").includes("https://api.openai.com"))
      .map((p) => path.relative(designDir, p));
    expect(hardcoded).toEqual([]);
  });
});

describe("requireApiKey", () => {
  test("prints source disclosure without leaking the key", () => {
    process.env.OPENAI_API_KEY = "sk-secret-value";
    const messages: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      messages.push(args.map(String).join(" "));
    };

    try {
      expect(requireApiKey()).toBe("sk-secret-value");
    } finally {
      console.error = originalError;
    }

    const stderr = messages.join("\n");
    expect(stderr).toContain("Using OpenAI key from OPENAI_API_KEY environment variable.");
    expect(stderr).not.toContain("sk-secret-value");
  });
});

describe("HOME unset, blank, or relative fallback", () => {
  const plantedOpenai = "sk-fake-cwd";
  const plantedGemini = "AIza-fake-cwd";
  const envOpenai = "sk-fake-env";
  const envGemini = "AIza-fake-env";

  function plantCwdTildeKeys(cwd: string): void {
    const plantedDir = path.join(cwd, "~", ".gstack");
    fs.mkdirSync(plantedDir, { recursive: true });
    fs.writeFileSync(path.join(plantedDir, "openai.json"), JSON.stringify({ api_key: plantedOpenai }));
    fs.writeFileSync(path.join(plantedDir, "gemini.json"), JSON.stringify({ api_key: plantedGemini }));
  }

  function childEnv(extra: Record<string, string | undefined>): Record<string, string> {
    const env: Record<string, string> = {};
    for (const k of ["PATH", "Path", "SYSTEMROOT", "SystemRoot", "COMSPEC", "ComSpec", "TMP", "TEMP", "TMPDIR"]) {
      const v = process.env[k];
      if (v !== undefined) env[k] = v;
    }
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    return env;
  }

  test("unset, empty, blank, tilde, or relative HOME never reads planted <cwd>/~/.gstack keys and resolves via os.homedir()", () => {
    plantCwdTildeKeys(tmpDir);
    process.env.OPENAI_API_KEY = envOpenai;
    process.env.GEMINI_API_KEY = envGemini;

    const spy = spyOn(os, "homedir").mockReturnValue(tmpHome);
    try {
      for (const value of [undefined, "", "   ", "~", "./relative-home"]) {
        if (value === undefined) delete process.env.HOME;
        else process.env.HOME = value;

        expect(resolveApiKeyInfo()).toMatchObject({ key: envOpenai, source: "env" });
        expect(resolveGeminiKeyInfo()).toMatchObject({ key: envGemini, source: "env" });
        expect(resolveProvider()).toMatchObject({ provider: "openai", key: envOpenai });
      }

      const realGstack = path.join(tmpHome, ".gstack");
      fs.mkdirSync(realGstack, { recursive: true });
      fs.writeFileSync(path.join(realGstack, "openai.json"), JSON.stringify({ api_key: "sk-homedir-key" }));
      fs.writeFileSync(path.join(realGstack, "gemini.json"), JSON.stringify({ api_key: "AIza-homedir" }));

      for (const value of [undefined, "", "   "]) {
        if (value === undefined) delete process.env.HOME;
        else process.env.HOME = value;

        expect(resolveApiKeyInfo()).toMatchObject({ key: "sk-homedir-key", source: "config" });
        expect(resolveGeminiKeyInfo()).toMatchObject({ key: "AIza-homedir", source: "config" });
      }
    } finally {
      spy.mockRestore();
    }
  });

  test("saveApiKey writes to os.homedir() and never creates <cwd>/~ when HOME is unset, blank, or tilde", () => {
    const spy = spyOn(os, "homedir").mockReturnValue(tmpHome);
    try {
      for (const value of [undefined, "", "   ", "~"]) {
        fs.rmSync(path.join(tmpHome, ".gstack"), { recursive: true, force: true });
        if (value === undefined) delete process.env.HOME;
        else process.env.HOME = value;

        saveApiKey("sk-saved-openai", "openai");
        saveApiKey("AIza-saved-gemini", "gemini");

        const openaiFile = path.join(tmpHome, ".gstack", "openai.json");
        const geminiFile = path.join(tmpHome, ".gstack", "gemini.json");
        expect(JSON.parse(fs.readFileSync(openaiFile, "utf-8"))).toEqual({ api_key: "sk-saved-openai" });
        expect(JSON.parse(fs.readFileSync(geminiFile, "utf-8"))).toEqual({ api_key: "AIza-saved-gemini" });
        expect(fs.existsSync(path.join(tmpDir, "~"))).toBe(false);
        if (process.platform !== "win32") {
          expect(fs.statSync(openaiFile).mode & 0o777).toBe(0o600);
          expect(fs.statSync(geminiFile).mode & 0o777).toBe(0o600);
        }
      }
    } finally {
      spy.mockRestore();
    }
  });

  test("fails closed when no valid home directory is available (reads fall through to env; saveApiKey throws without writing to cwd)", () => {
    plantCwdTildeKeys(tmpDir);
    const cwdGstack = path.join(tmpDir, ".gstack");
    fs.mkdirSync(cwdGstack, { recursive: true });
    fs.writeFileSync(path.join(cwdGstack, "openai.json"), JSON.stringify({ api_key: "sk-cwd-dot" }));

    delete process.env.HOME;
    process.env.OPENAI_API_KEY = envOpenai;

    for (const broken of [() => "", () => "~", () => { throw new Error("no passwd entry"); }]) {
      const spy = spyOn(os, "homedir").mockImplementation(broken);
      try {
        expect(resolveApiKeyInfo()).toMatchObject({ key: envOpenai, source: "env" });
        expect(() => saveApiKey("sk-fake-blocked")).toThrow(/home directory/i);
      } finally {
        spy.mockRestore();
      }
    }

    fs.rmSync(path.join(tmpDir, "~"), { recursive: true, force: true });
    fs.rmSync(cwdGstack, { recursive: true, force: true });
    const spy = spyOn(os, "homedir").mockReturnValue("");
    try {
      expect(() => saveApiKey("sk-fake-blocked")).toThrow(/home directory/i);
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(path.join(tmpDir, "~"))).toBe(false);
    expect(fs.existsSync(cwdGstack)).toBe(false);
  });

  test("subprocess with unset or empty HOME never reads planted <cwd>/~/.gstack keys", () => {
    plantCwdTildeKeys(tmpDir);
    const authUrl = pathToFileURL(path.resolve(import.meta.dir, "..", "src", "auth.ts")).href;
    const probeScript = path.join(tmpDir, "probe-read.ts");
    fs.writeFileSync(
      probeScript,
      [
        "import { resolveApiKeyInfo, resolveGeminiKeyInfo, resolveProvider } from " + JSON.stringify(authUrl) + ";",
        "const openai = resolveApiKeyInfo();",
        "const gemini = resolveGeminiKeyInfo();",
        "const provider = resolveProvider();",
        "console.log(JSON.stringify({",
        "  openaiWasPlanted: openai?.key === " + JSON.stringify(plantedOpenai) + ",",
        "  geminiWasPlanted: gemini?.key === " + JSON.stringify(plantedGemini) + ",",
        "  providerWasPlanted: provider?.key === " + JSON.stringify(plantedOpenai) + " || provider?.key === " + JSON.stringify(plantedGemini) + ",",
        "  openaiResolved: Boolean(openai?.key),",
        "  geminiResolved: Boolean(gemini?.key),",
        "}));",
      ].join("\n"),
    );

    for (const homeVal of [undefined, ""]) {
      const env = childEnv({
        HOME: homeVal,
        ...(process.platform === "win32" ? { USERPROFILE: tmpHome } : {}),
        OPENAI_API_KEY: envOpenai,
        GEMINI_API_KEY: envGemini,
      });
      const r = spawnSync(process.execPath, [...bunIsolationArgs(), probeScript], {
        cwd: tmpDir,
        encoding: "utf-8",
        timeout: 30_000,
        env,
      });
      expect(r.status, r.stderr).toBe(0);
      const result = JSON.parse(r.stdout.trim());
      expect(result).toEqual({
        openaiWasPlanted: false,
        geminiWasPlanted: false,
        providerWasPlanted: false,
        openaiResolved: true,
        geminiResolved: true,
      });
    }
  });

  test("subprocess saveApiKey with unset or empty HOME writes to resolved home and never creates <cwd>/~", () => {
    const authUrl = pathToFileURL(path.resolve(import.meta.dir, "..", "src", "auth.ts")).href;
    const preload = path.join(tmpDir, "homedir-preload.ts");
    fs.writeFileSync(
      preload,
      [
        "import os from \"os\";",
        "const fakeHome = process.env.TEST_FAKE_HOMEDIR;",
        "if (fakeHome) os.homedir = () => fakeHome;",
      ].join("\n"),
    );
    const writeScript = path.join(tmpDir, "probe-write.ts");
    fs.writeFileSync(
      writeScript,
      [
        "import { saveApiKey } from " + JSON.stringify(authUrl) + ";",
        "saveApiKey(\"sk-sub\", \"openai\");",
        "saveApiKey(\"AIza-1\", \"gemini\");",
      ].join("\n"),
    );

    for (const homeVal of [undefined, ""]) {
      fs.rmSync(path.join(tmpHome, ".gstack"), { recursive: true, force: true });
      const env = childEnv({
        HOME: homeVal,
        ...(process.platform === "win32" ? { USERPROFILE: tmpHome } : {}),
        TEST_FAKE_HOMEDIR: tmpHome,
      });
      const r = spawnSync(process.execPath, [...bunIsolationArgs(), "--preload", preload, writeScript], {
        cwd: tmpDir,
        encoding: "utf-8",
        timeout: 30_000,
        env,
      });
      expect(r.status, r.stderr).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(tmpHome, ".gstack", "openai.json"), "utf-8"))).toEqual({
        api_key: "sk-sub",
      });
      expect(JSON.parse(fs.readFileSync(path.join(tmpHome, ".gstack", "gemini.json"), "utf-8"))).toEqual({
        api_key: "AIza-1",
      });
      expect(fs.existsSync(path.join(tmpDir, "~"))).toBe(false);
    }
  });

  test("USERPROFILE is honored only on win32 when HOME is unset", () => {
    const otherHome = path.join(tmpDir, "userprofile-home");
    fs.mkdirSync(otherHome, { recursive: true });
    delete process.env.HOME;
    process.env.USERPROFILE = otherHome;

    const spy = spyOn(os, "homedir").mockReturnValue(tmpHome);
    try {
      saveApiKey("sk-win", "openai");
      const expectedHome = process.platform === "win32" ? otherHome : tmpHome;
      const otherExpected = process.platform === "win32" ? tmpHome : otherHome;
      expect(JSON.parse(fs.readFileSync(path.join(expectedHome, ".gstack", "openai.json"), "utf-8"))).toEqual({
        api_key: "sk-win",
      });
      expect(fs.existsSync(path.join(otherExpected, ".gstack", "openai.json"))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, "~"))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test("$D setup --key-stdin with unset HOME writes to resolved home and never creates <cwd>/~", () => {
    const cliPath = path.resolve(import.meta.dir, "..", "src", "cli.ts");
    const preload = path.join(tmpDir, "setup-preload.ts");
    const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=";
    fs.writeFileSync(
      preload,
      [
        "import os from \"os\";",
        "const fakeHome = process.env.TEST_FAKE_HOMEDIR;",
        "if (fakeHome) os.homedir = () => fakeHome;",
        "globalThis.fetch = (async () => Response.json({ output: [{ type: \"image_generation_call\", result: " + JSON.stringify(tinyPng) + " }] })) as typeof fetch;",
      ].join("\n"),
    );

    const env = childEnv({
      HOME: undefined,
      ...(process.platform === "win32" ? { USERPROFILE: tmpHome } : {}),
      GSTACK_HOME: path.join(tmpDir, "gstack-state"),
      TEST_FAKE_HOMEDIR: tmpHome,
    });
    const r = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), "--preload", preload, cliPath, "setup", "--provider", "openai", "--key-stdin"],
      {
        cwd: tmpDir,
        encoding: "utf-8",
        timeout: 30_000,
        input: "sk-set",
        stdio: ["pipe", "pipe", "pipe"],
        env,
      },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("Key saved to ~/.gstack/openai.json (0600 permissions).");
    expect(JSON.parse(fs.readFileSync(path.join(tmpHome, ".gstack", "openai.json"), "utf-8"))).toEqual({
      api_key: "sk-set",
    });
    expect(fs.existsSync(path.join(tmpDir, "~"))).toBe(false);
  });

  test("preserves trailing whitespace in valid absolute home directories without clobbering siblings", () => {
    if (process.platform === "win32") return;
    const siblingA = path.join(tmpDir, "profile");
    const siblingB = path.join(tmpDir, "profile ");
    fs.mkdirSync(path.join(siblingA, ".gstack"), { recursive: true });
    fs.mkdirSync(siblingB, { recursive: true });
    fs.writeFileSync(path.join(siblingA, ".gstack", "openai.json"), JSON.stringify({ api_key: "sk-a" }));

    process.env.HOME = siblingB;
    saveApiKey("sk-b", "openai");
    expect(JSON.parse(fs.readFileSync(path.join(siblingA, ".gstack", "openai.json"), "utf-8"))).toEqual({ api_key: "sk-a" });
    expect(JSON.parse(fs.readFileSync(path.join(siblingB, ".gstack", "openai.json"), "utf-8"))).toEqual({ api_key: "sk-b" });
    expect(resolveApiKeyInfo()).toMatchObject({ key: "sk-b", source: "config" });

    // Same preservation when the path comes from os.homedir() with HOME unset.
    delete process.env.HOME;
    const spy = spyOn(os, "homedir").mockReturnValue(siblingB);
    try {
      saveApiKey("sk-c", "openai");
      expect(JSON.parse(fs.readFileSync(path.join(siblingA, ".gstack", "openai.json"), "utf-8"))).toEqual({ api_key: "sk-a" });
      expect(JSON.parse(fs.readFileSync(path.join(siblingB, ".gstack", "openai.json"), "utf-8"))).toEqual({ api_key: "sk-c" });
      expect(resolveApiKeyInfo()).toMatchObject({ key: "sk-c", source: "config" });
    } finally {
      spy.mockRestore();
    }
  });
});
