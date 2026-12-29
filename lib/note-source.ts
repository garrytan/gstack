/**
 * Where gstack puts a person's notes in a brain, and the check that it is not
 * a code project.
 *
 * gbrain picks a source itself when a write names none: the only source with a
 * folder, a `.gbrain-source` pin, or the folder the command runs in. In a new
 * brain that is the code project /sync-gbrain just added, and gbrain keeps a
 * file of every page in its source's folder. So every gstack write names its
 * source, and one that would land in a code project is refused.
 */

import { spawnSync } from "child_process";
import { existsSync, readFileSync, statSync } from "fs";
import { extname, join } from "path";
import { gbrainConfigDir, spawnGbrain } from "./gbrain-exec";
import { parseSourcesList, readSourceStrategy, type GbrainSourceRow } from "./gbrain-sources";
import { gbrainSlug } from "./memory-ingest-landing";
import { resolveStateRoot } from "./state-root";

const CODE_FILES = new Set(
  (".ts .tsx .js .jsx .mjs .cjs .py .rb .go .rs .java .kt .kts .swift .m .mm .c .h .cc .cpp .hpp .cs .php .pl .lua .r .jl .scala .clj .ex .exs .erl .hs .ml .fs .dart .vue .svelte .astro " +
    ".html .css .scss .less .sql .sh .bash .zsh .ps1 .bat .gradle .tf .proto .graphql .sol .zig .nim .ipynb").split(" "),
);
const NOTE_FILES = new Set([".md", ".mdx", ".markdown", ".txt", ".org"]);

/** The source gstack's notes go to: the one the person set for gbrain, else gbrain's own `default`. */
export function noteSource(env: NodeJS.ProcessEnv = process.env): string {
  return env.GBRAIN_SOURCE?.trim() || "default";
}

/** A Git folder that holds at least as much code as text. A folder of notes with a few scripts is not one. */
export function isCodeProject(folder: string): boolean {
  if (!existsSync(folder)) return false;
  const r = spawnSync("git", ["-C", folder, "ls-files", "-z"], { encoding: "utf-8", timeout: 30_000, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) return false;
  let code = 0;
  let notes = 0;
  for (const file of r.stdout.split("\0")) {
    if (/(^|\/)\./.test(file)) continue;
    const ext = extname(file).toLowerCase();
    if (CODE_FILES.has(ext)) code++;
    else if (NOTE_FILES.has(ext)) notes++;
  }
  return code > 0 && code >= notes;
}

/** True when a source is a code project: registered as one by gstack, synced as code, or bound to a folder of code. */
export function isCodeSource(row: GbrainSourceRow): boolean {
  if (row.id?.startsWith("gstack-code-") || readSourceStrategy(row) === "code") return true;
  return !!row.local_path && isCodeProject(row.local_path);
}

/** The brain runs on another machine, so nothing it stores is written to a folder here. */
export function isThinClient(env: NodeJS.ProcessEnv = process.env): boolean {
  const dir = gbrainConfigDir(env);
  try {
    return !!dir && !!JSON.parse(readFileSync(join(dir, "config.json"), "utf-8"))?.remote_mcp;
  } catch {
    return false;
  }
}

/** gbrain's sources, or null when it did not answer; `none` when this gbrain has no sources at all. */
export function readSources(env?: NodeJS.ProcessEnv): GbrainSourceRow[] | "none" | null {
  const r = spawnGbrain(["sources", "list", "--json"], { baseEnv: env, timeout: 30_000, announce: false });
  if (r.status !== 0) {
    const gone = (r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
    return gone || /unknown command/i.test(`${r.stderr}${r.stdout}`) ? "none" : null;
  }
  try {
    return parseSourcesList(JSON.parse(r.stdout || "null"));
  } catch {
    return null;
  }
}

/** The folder gbrain writes files of `default` to when that source has none of its own. */
export function sharedPageFolder(env?: NodeJS.ProcessEnv): string | null {
  const r = spawnGbrain(["config", "get", "sync.repo_path"], { baseEnv: env, timeout: 30_000, announce: false });
  const folder = r.status === 0 ? r.stdout.trim().split("\n").pop()!.trim() : "";
  return folder && existsSync(folder) ? folder : null;
}

/** What is wrong with `default` when its files go to a code project through gbrain's older `sync.repo_path` setting. */
export function sharedFolderProblem(sources: GbrainSourceRow[], env?: NodeJS.ProcessEnv): string | null {
  if (sources.find((row) => row.id === "default")?.local_path) return null;
  const folder = sharedPageFolder(env);
  if (!folder || !(isCodeProject(folder) || sources.some((row) => row.local_path === folder && isCodeSource(row)))) return null;
  return `gbrain saves the files of your notes in the code project ${folder} (its setting sync.repo_path). To keep notes out of it, run: gbrain config unset sync.repo_path (if it comes back, update gbrain: older versions set it at every sync)`;
}

/** What the last sync learned (bin/gstack-gbrain-sync.ts writes it), for when gbrain can't be asked. */
function lastSync(env?: NodeJS.ProcessEnv): { code_sources?: Record<string, { path?: string }>; notes_check?: { settings?: string[] } } {
  try {
    return JSON.parse(readFileSync(join(resolveStateRoot(env), ".gbrain-sync-state.json"), "utf-8")) ?? {};
  } catch {
    return {};
  }
}

/**
 * The file of a page just saved with `put`, when gbrain wrote it into a code
 * project after all: while `gbrain serve` holds a PGLite brain, gbrain saves
 * pages but does not say which folders its sources use.
 */
export function savedInProject(slug: string, since: number, env?: NodeJS.ProcessEnv): string | null {
  const root = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf-8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
  const folders = Object.values(lastSync(env).code_sources ?? {}).map((s) => s.path ?? "");
  if (root.status === 0 && isCodeProject(root.stdout.trim())) folders.push(root.stdout.trim());
  for (const folder of folders.filter(Boolean)) {
    const file = join(folder, `${gbrainSlug(slug)}.md`);
    const at = statSync(file, { throwIfNoEntry: false });
    if (at && at.mtimeMs >= since - 1000) return file;
  }
  return null;
}

/**
 * Why a note must not go to `id` now, or null. `writesFile` is for `put`, which
 * also writes the page's file through sync.repo_path (an import does not), and
 * which works while gbrain can't list its sources: then this goes by the last
 * sync, and the caller looks afterwards with savedInProject.
 */
export function refuseNoteSource(id: string, opts: { env?: NodeJS.ProcessEnv; writesFile: boolean }): string | null {
  const env = opts.env ?? process.env;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) return "GBRAIN_SOURCE is not the name of a gbrain source. See the names with: gbrain sources list";
  if (isThinClient(env)) return null;
  const sources = readSources(env);
  if (sources === "none") return null;
  if (sources === null && opts.writesFile) {
    const last = lastSync(env);
    if (id.startsWith("gstack-code-") || last.code_sources?.[id]) return `gbrain source ${id} is a code project, so your private notes would be saved inside it. Name a source that holds notes`;
    const known = id === "default" ? last.notes_check?.settings?.[0] : undefined;
    return known ? `${known}. That is what the last sync found; if you changed it since, run /sync-gbrain` : null;
  }
  if (sources === null) return "gbrain did not say which folders its sources use, so gstack can't tell whether your notes would end up in a code project. Check with: gbrain sources list";
  const row = sources.find((r) => r.id === id);
  if (row && isCodeSource(row)) {
    return (
      `gbrain source ${id} is the code project ${row.local_path || "(no folder on this machine)"}, so your private notes would be saved inside it. ` +
      (id === "default"
        ? "Give default a folder of its own, outside any project: gbrain sources set-path default <folder>"
        : env.GBRAIN_SOURCE?.trim() === id
          ? "GBRAIN_SOURCE names it: unset GBRAIN_SOURCE, or set it to a source that holds notes"
          : "Name a source that holds notes")
    );
  }
  return id === "default" && opts.writesFile ? sharedFolderProblem(sources, env) : null;
}
