/**
 * What gstack-memory-ingest writes for ordinary notes: every line of them, and
 * nothing again for a stored note that did not change.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { spawnSync } from "child_process";
import { leaveOutSecrets } from "../lib/memory-page-secrets";

const ROOT = join(import.meta.dir, "..");
const ORDINARY = [
  "The token is refreshed before each call; see src/auth/session2.ts.",
  "Password: required, at least 8 characters.",
  "The API key is in 1Password.",
  "The secret is `process.env.STRIPE_KEY2`.",
  "token = await getToken2(req)",
  "export API_KEY=<your key>",
  "commit 0e90804a1b2c3d4e5f60718293a4b5c6d7e8f901",
  "Tests: pass: 12/12, fail: 0",
  "Write to bob@example.com.",
  JSON.stringify({ ts: "2026-12-27T01:02:03Z", type: "pitfall", key: "use-bun-1-4-4-for-tests", insight: "Path C:\\new\\table; then \"quote\" it", confidence: 8 }),
  JSON.stringify({ event: "completed", skill: "ship", branch: "someone/fix-4410", session: "48211-1766797323", duration_s: 120 }),
];

describe("page text", () => {
  test("ordinary lines stay as they are", () => {
    for (const line of ORDINARY) expect(leaveOutSecrets(line)).toEqual({ text: line, leftOut: 0 });
    const note = `---\nstatus: in-progress\nbranch: main\n---\r\n\n${ORDINARY.join("\n")}\n`;
    expect(leaveOutSecrets(note)).toEqual({ text: note, leftOut: 0 });
  });
});

describe("stored notes", () => {
  let dir: string;
  let state: string;
  const imports = () => (existsSync(join(dir, "imports")) ? readFileSync(join(dir, "imports"), "utf-8").trim().split("\n").length : 0);
  const entries = () => Object.values(JSON.parse(readFileSync(state, "utf-8")).sessions) as Array<Record<string, unknown>>;

  function ingest(): void {
    const home = join(dir, "home");
    const run = spawnSync("bun", [join(ROOT, "bin", "gstack-memory-ingest.ts"), "--incremental", "--quiet"], {
      cwd: dir,
      encoding: "utf-8",
      timeout: 60_000,
      env: { ...process.env, HOME: home, GSTACK_HOME: join(home, ".gstack"), GSTACK_STATE_ROOT: join(home, ".gstack"), PATH: `${join(dir, "bin")}:${process.env.PATH}` },
    });
    expect(run.status).toBe(0);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gstack-page-text-"));
    state = join(dir, "home", ".gstack", ".transcript-ingest-state.json");
    const note = join(dir, "home", ".gstack", "projects", "acme", "checkpoints", "20261227-120000-note.md");
    mkdirSync(dirname(note), { recursive: true });
    writeFileSync(note, ORDINARY.join("\n"));
    const gbrain = join(dir, "bin", "gbrain");
    mkdirSync(dirname(gbrain));
    writeFileSync(gbrain, `#!/bin/sh
case "$1" in
  --help) echo '  import <dir>';;
  doctor) echo '{"engine":"pglite"}';;
  sources) echo '{"sources":[]}';;
  import) echo x >> '${join(dir, "imports")}'; echo '{"status":"ok","imported":1,"skipped":0,"errors":0,"total_files":1}';;
  *) echo '{}';;
esac
`);
    chmodSync(gbrain, 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("an unchanged note from an earlier version is read once and not imported again", () => {
    ingest();
    expect(imports()).toBe(1);
    const earlier = JSON.parse(readFileSync(state, "utf-8"));
    for (const entry of Object.values(earlier.sessions) as Array<Record<string, unknown>>) delete entry.key_check;
    writeFileSync(state, JSON.stringify(earlier));

    ingest();
    expect(imports()).toBe(1);
    expect(entries().map((entry) => entry.key_check)).toEqual([1]);
  });
});
