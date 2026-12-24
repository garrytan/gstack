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

/** Without the variables that point Git at another repository than `folder`, such as inside a Git hook. */
function envFor(): NodeJS.ProcessEnv {
  const { GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR, GIT_CONFIG, GIT_CEILING_DIRECTORIES, ...rest } = process.env;
  return { ...rest, LC_ALL: "C" };
}

/** Git gave no answer: it ran out of time, was killed, or the machine could not start it just then, so asking again later can succeed. */
export class GitNoAnswer extends Error {}

/**
 * Git's output for `folder`; "" when the folder is gone, is in no repository, or has no such remote. Throws when Git
 * is missing or could not read the repository, including a `.git` that is broken, and GitNoAnswer when it gave no answer.
 */
export function gitAnswer(folder: string, args: string[], timeout = 5000): string {
  const cwd = resolve(folder);
  if (!existsSync(cwd)) return "";
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8", timeout, maxBuffer: 256 * 1024 * 1024, env: envFor() });
  if (r.status === 0) return r.stdout.replace(/\r?\n$/, ""); // a path can begin or end with a space
  const said = r.stderr || "";
  if (/No such remote|must be run in a work tree/i.test(said)) return "";
  if (/not a git repository/i.test(said) && !insideGitFolder(cwd)) return "";
  const why = `Git could not read ${cwd}: ${(said || r.error?.message || "no answer").trim().split("\n")[0]}`;
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  throw r.signal || ["ETIMEDOUT", "EAGAIN", "ENOMEM", "EMFILE", "ENFILE"].includes(code ?? "") ? new GitNoAnswer(why) : new Error(why);
}
