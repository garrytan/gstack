/**
 * git-answer — ask Git about a folder, telling "there is none" apart from "Git could not say".
 *
 * Callers use the answer to find a repository's "no" or `deny`, so a failed lookup must never read as "no repository".
 */
import { existsSync } from "fs";
import { dirname, join, resolve } from "path";
import { spawnSync } from "./spawn-sync";

function insideGitFolder(folder: string): boolean {
  for (let dir = folder; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/**
 * Git's output for `folder`; "" when the folder is gone, is in no repository, or has no such remote. Throws when Git
 * is missing, timed out, or could not read the repository, including a `.git` that is broken.
 */
export function gitAnswer(folder: string, args: string[], timeout = 5000): string {
  const cwd = resolve(folder);
  if (!existsSync(cwd)) return "";
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8", timeout, env: { ...process.env, LC_ALL: "C" } });
  if (r.status === 0) return r.stdout.trim();
  const said = r.stderr || "";
  if (/No such remote|must be run in a work tree/i.test(said)) return "";
  if (/not a git repository/i.test(said) && !insideGitFolder(cwd)) return "";
  throw new Error(`Git could not read ${cwd}: ${(said || r.error?.message || "no answer").trim().split("\n")[0]}`);
}
