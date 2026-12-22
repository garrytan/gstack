/**
 * Gemini on Vertex AI: setup, request shapes, precedence and failures, with a
 * fake gcloud on PATH and a fake fetch (no network, no spend). The same request
 * shapes were also sent to the live endpoints on 2026-12-22.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { checkMockup } from "../src/check";
import { requireProvider, resolveProvider, saveApiKey, saveVertexProject, type ProviderKey } from "../src/auth";
import { DESIGN_IMAGE_MODEL_ENV, DESIGN_MODEL_ENV, GEMINI_DEFAULT_MODELS } from "../src/models";
import { geminiFailure, geminiSwitchFix, imageRequest, visionRequest } from "../src/provider";
import { listReceipts } from "../../lib/egress-receipt";

const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=";
const TOKEN = "ya29.fixture-not-a-real-token";
const GEMINI_KEY = "AIzaFixtureNotARealKey0000000000000000";
const BASE = "https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global";
const IMAGE_URL = `${BASE}/publishers/google/models/${GEMINI_DEFAULT_MODELS.image}:generateContent`;
const ENV_KEYS = ["HOME", "GSTACK_HOME", "PATH", "OPENAI_API_KEY", "GEMINI_API_KEY", "GSTACK_DESIGN_PROVIDER", DESIGN_MODEL_ENV, DESIGN_IMAGE_MODEL_ENV];

let dir: string;
let errors: string[];
const saved: Record<string, string | undefined> = {};
const savedConsoleError = console.error;

/** A gcloud that logs its arguments, then prints `token` (or fails as a signed-out one does). */
function fakeGcloud(token: string | null) {
  const body = token === null ? "exit 1" : `echo '${token}'`;
  fs.writeFileSync(path.join(dir, "gcloud"), `#!/bin/sh\necho "$*" >> '${dir}/gcloud.log'\n${body}\n`, { mode: 0o755 });
}
const gcloudCalls = () => {
  try { return fs.readFileSync(path.join(dir, "gcloud.log"), "utf8").trim().split("\n"); } catch { return []; }
};
const configFile = () => path.join(dir, ".gstack", "gemini.json");
const config = () => JSON.parse(fs.readFileSync(configFile(), "utf8"));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "design-vertex-"));
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; if (k !== "PATH") delete process.env[k]; }
  process.env.HOME = dir;
  process.env.GSTACK_HOME = dir;
  process.env.PATH = `${dir}${path.delimiter}${saved.PATH}`;
  fakeGcloud(TOKEN);
  errors = [];
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
});

afterEach(() => {
  console.error = savedConsoleError;
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("$D setup --vertex-project", () => {
  const requests = () => fs.readFileSync(path.join(dir, "requests.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  const cli = (args: string[], env: Record<string, string> = {}) => {
    const preload = path.join(dir, "stub.ts");
    fs.writeFileSync(preload, `import { appendFileSync } from "node:fs";
globalThis.fetch = (async (url: unknown, init: any) => {
  appendFileSync(${JSON.stringify(path.join(dir, "requests.jsonl"))}, JSON.stringify({ url: String(url), headers: init?.headers ?? {} }) + "\\n");
  return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: ${JSON.stringify(TINY_PNG)} } }] }, finishReason: "STOP" }] });
}) as typeof fetch;
`);
    return spawnSync(process.execPath, ["--no-env-file", "--preload", preload, path.join(import.meta.dir, "..", "src", "cli.ts"), ...args], {
      encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH!, HOME: dir, GSTACK_HOME: path.join(dir, "state"), TMPDIR: dir, ...env },
    });
  };

  // Value: protects=a user whose Cloud organization blocks API keys gets mockups from their gcloud login;
  //   fails_when=Gemini needs an API key again; seam=fetch preload stub and a fake gcloud
  test("saves only the project, smoke-tests Vertex, and later runs use it without storing or printing the token", () => {
    const setup = cli(["setup", "--vertex-project", "demo-project"]);
    expect(setup.status, setup.stderr).toBe(0);
    expect(setup.stdout).toContain("Smoke test PASSED.");
    expect(config()).toEqual({ vertex_project: "demo-project" });
    expect(fs.statSync(configFile()).mode & 0o777).toBe(0o600);

    const out = path.join(dir, "mock.png");
    const run = cli(["generate", "--brief", "a settings page", "--output", out], { GEMINI_API_KEY: GEMINI_KEY });
    expect(run.status, run.stderr).toBe(0);
    expect(fs.readFileSync(out).toString("base64")).toBe(TINY_PNG);
    expect(run.stderr).toContain("Using Gemini key from gcloud login (Vertex AI project demo-project, set in ~/.gstack/gemini.json).");
    expect(run.stderr).not.toContain("free tier");
    for (const request of requests()) {
      expect(request.url).toBe(IMAGE_URL);
      expect(request.headers).toEqual({ Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" });
    }
    expect(listReceipts(path.join(dir, "state")).map(x => [x.sink, x.host])).toEqual([
      ["design-gemini", "aiplatform.googleapis.com"], ["design-gemini", "aiplatform.googleapis.com"],
    ]);
    const ledger = fs.readFileSync(path.join(dir, "state", "security", "egress.jsonl"), "utf8");
    expect(setup.stdout + setup.stderr + run.stdout + run.stderr + ledger).not.toContain(TOKEN);
  });

  test("a signed-out gcloud, a bad project ID or a conflicting flag exits 1 and leaves a saved key alone", () => {
    saveApiKey(GEMINI_KEY, "gemini");
    const refused = (args: string[], message: string) => {
      const r = cli(["setup", ...args]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(message);
      expect(config()).toEqual({ api_key: GEMINI_KEY });
    };
    refused(["--vertex-project", "../other"], "is not a Google Cloud project ID.\nFix: ");
    refused(["--vertex-project"], "is not a Google Cloud project ID.\nFix: ");
    refused(["--provider", "openai", "--vertex-project", "demo-project"], "drop --provider openai");
    fakeGcloud(null);
    refused(["--vertex-project", "demo-project"], "gcloud auth application-default login");
    expect(fs.existsSync(path.join(dir, "requests.jsonl"))).toBe(false);
  });
});

describe("picking Vertex AI", () => {
  test("a saved project wins over GEMINI_API_KEY; saving a key switches back", () => {
    process.env.GEMINI_API_KEY = GEMINI_KEY;
    saveVertexProject("demo-project");
    expect(resolveProvider()).toMatchObject({ provider: "gemini", key: TOKEN, vertexProject: "demo-project" });
    expect(gcloudCalls()).toEqual(["auth application-default print-access-token"]);
    saveApiKey(GEMINI_KEY, "gemini");
    expect(imageRequest(resolveProvider()!, { prompt: "p", size: "1024x1024", quality: "low" }).url).toStartWith("https://generativelanguage.googleapis.com/");
  });

  test("an OpenAI key still comes first, and gcloud is not run unless Gemini is picked", () => {
    saveVertexProject("demo-project");
    process.env.OPENAI_API_KEY = "sk-env";
    expect(resolveProvider()!.provider).toBe("openai");
    expect(geminiSwitchFix()).toContain("Vertex AI project demo-project");
    expect(gcloudCalls()).toEqual([]);
    process.env.GSTACK_DESIGN_PROVIDER = "gemini";
    expect(resolveProvider()!.vertexProject).toBe("demo-project");
  });

  test("no token or a malformed saved project stops the run instead of billing GEMINI_API_KEY", () => {
    process.env.GEMINI_API_KEY = GEMINI_KEY;
    saveVertexProject("demo-project");
    fakeGcloud(null);
    expect(() => requireProvider()).toThrow(/gcloud gave no access token\.\nFix: [^\n]*#design-vertex-auth$/);
    for (const project of ["", "../other", 7, null]) {
      fs.writeFileSync(configFile(), JSON.stringify({ vertex_project: project }));
      expect(() => requireProvider()).toThrow(/is not a Google Cloud project ID\.\nFix: [^\n]*#design-vertex-auth$/);
    }
    expect(errors).toEqual([]);
  });
});

test("on OpenAI, a malformed saved project never breaks the unverified-organization fallback", async () => {
  fs.mkdirSync(path.join(dir, ".gstack"));
  fs.writeFileSync(configFile(), JSON.stringify({ vertex_project: "../other" }));
  fs.writeFileSync(path.join(dir, "shot.png"), Buffer.from(TINY_PNG, "base64"));
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("Your organization must be verified", { status: 403 })) as unknown as typeof fetch;
  try {
    const checked = await checkMockup(path.join(dir, "shot.png"), "brief", { apiKey: "sk-unverified" });
    expect(checked).toMatchObject({ status: "skipped", issues: expect.stringContaining("Fix: or use Gemini instead") });
  } finally {
    globalThis.fetch = savedFetch;
  }
});

describe("Vertex AI requests and failures", () => {
  const vertex: ProviderKey = { provider: "gemini", key: TOKEN, source: "test", vertexProject: "demo-project" };
  const { vertexProject: _, ...direct } = vertex;

  test("image and vision bodies match the Gemini API's, apart from the vision model's publisher prefix", () => {
    const ask = { prompt: "p", size: "1024x1536", quality: "high", images: [TINY_PNG] };
    expect(imageRequest(vertex, ask).url).toBe(IMAGE_URL);
    expect(imageRequest(vertex, ask).init.body).toBe(imageRequest(direct, ask).init.body);

    const messages = [{ role: "user", content: "hi" }];
    const vision = visionRequest(vertex, messages, 20);
    expect(vision.url).toBe(`${BASE}/endpoints/openapi/chat/completions`);
    expect(vision.init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    const directBody = JSON.parse(visionRequest(direct, messages, 20).init.body);
    expect(JSON.parse(vision.init.body)).toEqual({ ...directBody, model: `google/${GEMINI_DEFAULT_MODELS.vision}` });
  });

  test("401 and 403 name the Google Cloud fix, never AI Studio; a 429 is retried", () => {
    const failure = (status: number, details: unknown[] = []) =>
      geminiFailure(vertex, status, JSON.stringify({ error: { message: "nope", details } }), "image");
    expect(failure(401)).toMatchObject({ retryable: false, message: expect.stringContaining("\nFix: run gcloud auth application-default login.") });
    expect(failure(403)).toMatchObject({ retryable: false, message: expect.stringContaining("gcloud services enable aiplatform.googleapis.com --project demo-project") });
    expect(failure(429, [{ retryDelay: "2s" }])).toMatchObject({ retryable: true, retryAfterMs: 2000 });
    for (const status of [401, 403, 404, 429, 500]) expect(failure(status).message).not.toContain("AI Studio");
  });
});
