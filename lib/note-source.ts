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

import { spawnSync } from "./spawn-sync";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "fs";
import { dirname, extname, join, resolve } from "path";
import { gbrainConfigDir, spawnGbrain } from "./gbrain-exec";
import { coversPath, parseSourcesList, readSourceStrategy, type GbrainSourceRow } from "./gbrain-sources";
import { gbrainSlug } from "./memory-ingest-landing";
import { resolveStateRoot } from "./state-root";

const CODE_FILES = new Set(
  (".ts .tsx .js .jsx .mjs .cjs .py .rb .go .rs .java .kt .kts .swift .m .mm .c .h .cc .cpp .hpp .cs .php .pl .lua .r .jl .scala .clj .ex .exs .erl .hs .ml .fs .dart .vue .svelte .astro " +
    ".html .css .scss .less .sql .sh .bash .zsh .ps1 .bat .gradle .tf .hcl .nix .proto .graphql .sol .zig .nim .ipynb .yaml .yml").split(" "),
);
/** With one of these at its top, a repository is a code project even when it holds much more text than code. */
const PROJECT_FILES = /^(package\.json|deno\.jsonc?|cargo\.toml|go\.mod|pyproject\.toml|setup\.py|requirements\.txt|gemfile|composer\.json|pom\.xml|build\.gradle(\.kts)?|cmakelists\.txt|makefile|dockerfile|package\.swift|mix\.exs|flake\.nix|.+\.(sln|csproj|cabal|gemspec))$/i;
const NOTE_FILES = new Set([".md", ".mdx", ".markdown", ".txt", ".org"]);

/** The source gstack's notes go to: the one the person set for gbrain, else gbrain's own `default`. */
export function noteSource(env: NodeJS.ProcessEnv = process.env): string {
  return env.GBRAIN_SOURCE?.trim() || "default";
}

/** First folder of the pages gstack-memory-ingest saves (each memory type with an "s"). */
export const NOTE_FOLDERS = [
  "transcripts", "eurekas", "learnings", "decisions", "checkpoints", "timelines", "ceo-plans", "design-docs", "retros", "builder-profile-entrys",
];
/** First folder of the pages gstack's skills save, now or before (skillSaveMap in scripts/resolvers/gbrain.ts, bin/gstack-distill-apply). */
export const SKILL_FOLDERS = [
  "office-hours", "ceo-plans", "eng-reviews", "design-reviews", "devex-reviews", "retros", "design-systems", "releases", "entities", "nuggets", "security-audits", "investigations",
];
/** Every folder gstack's notes can be in. */
export const PAGE_FOLDERS = [...new Set([...NOTE_FOLDERS, ...SKILL_FOLDERS])];

/**
 * A Git folder that holds at least as much code as text, or a tenth of it when
 * a project file is at its top. A folder of notes with a few scripts is not
 * one: gbrain itself puts a package.json into those, so that file alone says
 * nothing. Notes that were saved in a project don't count as text, so they can't
 * make it look like a notes folder.
 */
export function isCodeProject(folder: string): boolean {
  if (!existsSync(folder)) return false;
  const r = spawnSync("git", ["-C", folder, "ls-files", "-co", "--exclude-standard", "-z"], { encoding: "utf-8", timeout: 30_000, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) return false;
  let code = 0;
  let textPerCode = 1;
  let notes = 0;
  for (const file of r.stdout.split("\0")) {
    if (PROJECT_FILES.test(file)) {
      textPerCode = 10;
      if (file.toLowerCase() !== "package.json") code++;
      continue;
    }
    if (/(^|\/)\./.test(file) || PAGE_FOLDERS.includes(file.split("/")[0])) continue;
    const ext = extname(file).toLowerCase();
    if (CODE_FILES.has(ext)) code++;
    else if (NOTE_FILES.has(ext)) notes++;
  }
  return code > 0 && notes <= code * textPerCode;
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

/**
 * What is wrong with a source that has no folder of its own when its files go
 * to a code project through gbrain's older `sync.repo_path` setting. An import
 * writes no files, and gbrain later writes none into a folder that is another
 * source's; without one, a full `gbrain sync` could still put them there.
 */
export function sharedFolderProblem(id: string, sources: GbrainSourceRow[], opts: { env?: NodeJS.ProcessEnv; writesFile: boolean }): string | null {
  if (sources.find((row) => row.id === id)?.local_path) return null;
  const folder = sharedPageFolder(opts.env);
  if (!folder) return null;
  const owners = sources.filter((row) => row.id !== id && coversPath(row.local_path, folder));
  if (!opts.writesFile && owners.length > 0) return null;
  if (!isCodeProject(folder) && !owners.some(isCodeSource)) return null;
  return `gbrain saves the files of your notes in the code project ${folder} (its setting sync.repo_path). To keep notes out of it, run: gbrain config unset sync.repo_path (if it comes back, update gbrain: older versions set it at every sync)`;
}

/** Why notes must not go to source `id`, given gbrain's sources, or null. */
export function placeProblem(id: string, sources: GbrainSourceRow[], opts: { env?: NodeJS.ProcessEnv; writesFile: boolean }): string | null {
  const row = sources.find((r) => r.id === id);
  if (!row || !isCodeSource(row)) return sharedFolderProblem(id, sources, opts);
  return (
    `gbrain source ${id} is ${row.local_path ? `the code project ${row.local_path}` : "a code project"}, so your private notes would be saved inside it. ` +
    (id === "default"
      ? "Give default a folder of its own, outside any project: gbrain sources set-path default <folder> (when gbrain asks for it, copy the pages default already has into that folder first)"
      : (opts.env ?? process.env).GBRAIN_SOURCE?.trim() === id
        ? "GBRAIN_SOURCE names it: unset GBRAIN_SOURCE, or set it to a source that holds notes"
        : "Name a source that holds notes")
  );
}

/** What the last sync learned (bin/gstack-gbrain-sync.ts writes it), for when gbrain can't be asked. */
function lastSync(env?: NodeJS.ProcessEnv): { code_sources?: Record<string, { path?: string }>; notes_check?: { settings?: string[]; places?: string[] } } {
  try {
    return JSON.parse(readFileSync(join(resolveStateRoot(env), ".gbrain-sync-state.json"), "utf-8")) ?? {};
  } catch {
    return {};
  }
}

/** gbrain 0.60 keeps the files of a new brain's `default` in a folder of its own. */
function hasOwnContentFolder(env: NodeJS.ProcessEnv): boolean {
  const dir = gbrainConfigDir(env);
  if (!dir) return false;
  const content = join(dir, "content");
  try {
    return readdirSync(content).some((name) => existsSync(join(content, name, "default")));
  } catch {
    return false;
  }
}

/** The command that lists notes in code projects, as it works in any folder: a normal install puts gstack's bin on no PATH. */
const SYNC_BIN = join(import.meta.dir, "..", "bin", "gstack-gbrain-sync.ts").replaceAll("\\", "/");
export const CHECK_NOTES = `${/^[A-Za-z0-9_./:@+=-]+$/.test(SYNC_BIN) ? SYNC_BIN : process.platform === "win32" ? `"${SYNC_BIN}"` : `'${SYNC_BIN.replaceAll("'", "'\\''")}'`} --check-notes`;

/**
 * The file of a page just saved with `put`, when gbrain wrote it into a code
 * project after all: while `gbrain serve` holds a PGLite brain, gbrain saves
 * pages but does not say which folders its sources use.
 */
export function savedInProject(slug: string, source: string, since: number, env?: NodeJS.ProcessEnv): string | null {
  const root = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf-8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
  const folders = Object.values(lastSync(env).code_sources ?? {}).map((s) => s.path ?? "");
  if (root.status === 0 && isCodeProject(root.stdout.trim())) folders.push(root.stdout.trim());
  for (const folder of folders.filter(Boolean)) {
    for (const root of [folder, join(folder, ".sources", source)]) {
      const file = join(root, `${gbrainSlug(slug)}.md`);
      const at = statSync(file, { throwIfNoEntry: false });
      if (at && at.mtimeMs >= since - 1000) return file;
    }
  }
  return null;
}

/**
 * Skills write a page's draft to .gstack/tmp in the project and keep it when it
 * can't be saved. Where Git would pick that folder up, a line in the
 * repository's own exclude file keeps it out.
 */
export function keepDraftsOutOfGit(): void {
  const git = (...args: string[]) => spawnSync("git", args, { encoding: "utf-8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
  const top = git("rev-parse", "--show-toplevel").stdout?.trim();
  if (!top) return;
  const drafts = [...new Set([top, process.cwd()])].map((dir) => join(dir, ".gstack", "tmp")).filter((dir) => existsSync(dir));
  const seen = () => drafts.find((dir) => ["page.XXXXXX", "entity.XXXXXX"].some((name) => git("-C", dir, "check-ignore", "-q", name).status === 1));
  if (!seen()) return;
  const exclude = git("rev-parse", "--git-path", "info/exclude").stdout?.trim();
  try {
    const file = resolve(exclude);
    const text = existsSync(file) ? readFileSync(file, "utf-8") : "";
    if (exclude && !text.split(/\r?\n/).includes("**/.gstack/tmp/")) {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}**/.gstack/tmp/\n`);
    }
  } catch {}
  const still = seen();
  if (still) {
    console.error(`gstack-gbrain: Git still sees ${still}, where the draft of this page is. Do not commit it.`);
  }
}

/**
 * Why a note must not go to `id` now, or null. `writesFile` is for `put`, which
 * also writes the page's file (an import does not), and which works while
 * gbrain can't list its sources, for example because an open agent session holds
 * the database. Then only a place the last sync found to be fine will do, and
 * the caller looks afterwards with savedInProject.
 */
export function refuseNoteSource(id: string, opts: { env?: NodeJS.ProcessEnv; writesFile: boolean }): string | null {
  const env = opts.env ?? process.env;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) return "GBRAIN_SOURCE is not the name of a gbrain source. See the names with: gbrain sources list";
  if (id.startsWith("gstack-code-")) return placeProblem(id, [{ id }], opts);
  if (isThinClient(env)) return null;
  const sources = readSources(env);
  if (sources === "none") return sharedFolderProblem(id, [], opts);
  if (sources === null && opts.writesFile) {
    const last = lastSync(env).notes_check;
    if (last?.places?.includes(id) || (!last?.places && !last?.settings?.length && id === "default" && hasOwnContentFolder(env))) return null;
    const known = last?.settings?.[0];
    return known
      ? `${known}. That is what the last sync found; if you changed it since, run /sync-gbrain`
      : "gbrain is busy and gstack has not yet checked that it keeps your notes out of your code projects. Close other agent sessions that use gbrain and run /sync-gbrain once";
  }
  if (sources === null) return "gbrain did not say which folders its sources use, so gstack can't tell whether your notes would end up in a code project. Check with: gbrain sources list";
  return placeProblem(id, sources, opts);
}
