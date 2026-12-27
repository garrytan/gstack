/** The pre-push hook an earlier release installed, after an update: Git may write the link it starts as a link or, as on Windows by default, as a text file that setup replaces. */
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gitEnv } from "./helpers/git-env";

const ROOT = path.resolve(import.meta.dir, "..");
const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

for (const layout of ["link", "start program"]) test(`with a ${layout}: a key is blocked, a clean push goes through, and the hook brings itself up to date`, () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "earlier hook "));
  made.push(dir);
  const [tools, repo, origin] = ["gstack", "repo", "origin.git"].map((name) => path.join(dir, name)) as [string, string, string];
  for (const part of ["bin", "lib"]) fs.cpSync(path.join(ROOT, part), path.join(tools, part), { recursive: true, verbatimSymlinks: true });
  const started = path.resolve(`${tools}/bin/gstack-redact-prepush`);
  fs.rmSync(started);
  if (layout === "link") fs.symlinkSync("gstack-redact-prepush.sh", started);
  else fs.copyFileSync(`${started}-start.js`, started);

  const env = gitEnv({ GSTACK_HOME: path.join(dir, "state") });
  const run = (command: string, args: string[], input = "") => spawnSync(command, args, { cwd: repo, encoding: "utf8", timeout: 60_000, env, input });
  const git = (...args: string[]) => {
    const r = run("git", args);
    expect(r.status, `git ${args.join(" ")}: ${r.stderr}`).toBe(0);
  };
  fs.mkdirSync(repo);
  git("init", "-q", "--bare", origin);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  const hook = path.join(repo, ".git/hooks/pre-push");
  const earlier = ["#!/usr/bin/env bash", "# gstack-redact pre-push (managed)", "set -euo pipefail", '_input="$(cat; printf x)"', '_input="${_input%x}"',
    '_local="$(git rev-parse --git-path hooks/pre-push.local)"', 'if [ -x "$_local" ]; then', `  printf '%s' "$_input" | "$_local" "$@" || exit $?`, "fi", `printf '%s' "$_input" | bun "${started}" "$@"`, ""].join("\n");
  const install = () => {
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, earlier, { mode: 0o755 });
  };
  const upToDate = () => expect(fs.readFileSync(hook, "utf8")).toContain(`${started}-run`);
  const commit = (text: string) => {
    fs.writeFileSync(path.join(repo, "config.txt"), text);
    git("add", "config.txt");
    git("commit", "-qm", "change", "--allow-empty");
  };

  commit("clean\n");
  install();
  git("push", "-q", origin, "HEAD:refs/heads/main");
  upToDate();

  commit(`key ${["AKIA", "1234567890ABCDEF"].join("")}\n`);
  for (const again of [false, true]) {
    if (!again) install();
    const blocked = run("git", ["push", "-q", origin, "HEAD:refs/heads/main"]);
    expect(blocked.status, blocked.stderr).toBe(1);
    expect(blocked.stderr).toContain("BLOCKED the push");
    upToDate();
  }

  install();
  const refreshed = run("bun", [`${tools}/bin/gstack-redact`, "refresh-prepush-hooks"], JSON.stringify({ repos: [{ paths: [path.join(dir, "gone"), repo] }] }));
  expect(refreshed.status, refreshed.stderr).toBe(0);
  upToDate();
}, 180_000);
