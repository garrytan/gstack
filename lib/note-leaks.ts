/**
 * Finds a person's private notes inside code projects, where older versions of
 * gstack let gbrain put them. Read-only: it names each one and says what to
 * do, and the person deletes.
 *
 * A file counts only with a line in its front matter that gstack or gbrain
 * wrote into it, never because of its name or place alone:
 *   - `gstack_content_sha256: <64 hex>`: a note or session that
 *     gstack-memory-ingest saved;
 *   - `source_kind: put_page`: a page somebody saved with `gbrain put`, which
 *     gstack's skills once ran inside the project.
 * Taking that line out of a file is how a person keeps it.
 */

import { spawnSync } from "child_process";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "fs";
import { join, relative, sep } from "path";
import { spawnGbrain } from "./gbrain-exec";
import type { GbrainSourceRow } from "./gbrain-sources";
import { gbrainLookups, gbrainSlug, type GbrainRun, type LandingLookups } from "./memory-ingest-landing";
import { isCodeProject, isCodeSource, isThinClient, noteSource, readSources, sharedFolderProblem, sharedPageFolder } from "./note-source";

/** First folder of the pages gstack-memory-ingest saves (each memory type with an "s"). */
export const NOTE_FOLDERS = [
  "transcripts", "eurekas", "learnings", "decisions", "checkpoints", "timelines", "ceo-plans", "design-docs", "retros", "builder-profile-entrys",
];
/** First folder of the pages gstack's skills save, now or before (skillSaveMap in scripts/resolvers/gbrain.ts, bin/gstack-distill-apply). */
export const SKILL_FOLDERS = [
  "office-hours", "ceo-plans", "eng-reviews", "design-reviews", "devex-reviews", "retros", "design-systems", "releases", "entities", "nuggets", "security-audits", "investigations",
];
const FOLDERS = [...new Set([...NOTE_FOLDERS, ...SKILL_FOLDERS])];
const NOTE_MARK = /^gstack_content_sha256: ['"]?([0-9a-f]{64})['"]?\s*$/m;
const PUT_MARK = /^source_kind: ['"]?put_page['"]?\s*$/m;
const MARKS = "^(gstack_content_sha256: ['\"]?[0-9a-f]{64}|source_kind: ['\"]?put_page)['\"]?[[:space:]]*$";
/** Pages this machine has no record of are read one at a time. The rest is said to be unchecked. */
const MAX_PAGE_READS = 60;
const GIT_TIMEOUT_MS = 60_000;

/** The part of gstack-memory-ingest's state this reads. */
export interface SavedNotes {
  sessions: Record<string, { page_slug?: string; source_id?: string; content_sha256?: string; status?: string }>;
}

/** A note gstack-memory-ingest saved; a `gbrain put` page in a folder of gstack's skills; one anywhere else. */
type NoteKind = "note" | "skill" | "put";

export interface FoundNote {
  kind: NoteKind;
  /** Absolute path in the project, or null when only the page is left. */
  file: string | null;
  slug: string;
  /** The code source that holds the page, or null when only the file is left. */
  source: string | null;
  folder: string;
  git: "not committed" | "committed" | "pushed" | "no file";
  /** This machine's gstack saved it. A committed one it does not know can be a teammate's. */
  mine: boolean;
  /** Another place that holds this note: its own file, or the source gstack keeps notes in. */
  safe: boolean;
}

/** A note that is no longer in the project, but still in its Git history. */
export interface PastNote {
  folder: string;
  path: string;
  commit: string;
  pushed: boolean;
}

export interface NoteCheck {
  notes: FoundNote[];
  past: PastNote[];
  /** Settings that would put the next saved page into a project. */
  settings: string[];
  /** gbrain listed its sources, so `settings` is complete. */
  asked: boolean;
  /** What could not be checked. */
  unchecked: string[];
  /** Pages of notes are left, or gbrain did not answer everything: the next sync has to list the pages again. */
  again: boolean;
}

export interface CheckOptions {
  env?: NodeJS.ProcessEnv;
  saved: SavedNotes;
  /** Project folders known besides gbrain's sources (earlier syncs, the current one). */
  folders: string[];
  /** Without a local brain, or while it can't answer, only files and Git history are looked at. */
  brain: "ask" | "none" | "unavailable";
  /** The code sources whose pages are listed; files are looked at in every one. */
  pages: "all" | string[];
  /** Also look for notes that are only in a project's Git history. */
  history: boolean;
}

function git(folder: string, args: string[], input?: string): string | null {
  const r = spawnSync("git", ["-C", folder, "-c", "core.quotePath=false", ...args], {
    encoding: "utf-8", input, timeout: GIT_TIMEOUT_MS, maxBuffer: 512 * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"],
  });
  return r.status === 0 ? r.stdout : null;
}

/** The start of a file, enough for its front matter. */
function frontMatter(path: string): string {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return "";
  }
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const text = buffer.toString("utf-8", 0, readSync(fd, buffer, 0, buffer.length, 0));
    return /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(text)?.[1] ?? "";
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

const putKind = (slug: string): NoteKind => (SKILL_FOLDERS.includes(slug.split("/")[0]) ? "skill" : "put");

function kindOf(slug: string, front: string): { kind: NoteKind; sha?: string } | null {
  const sha = NOTE_MARK.exec(front)?.[1];
  if (sha) return { kind: "note", sha };
  return PUT_MARK.test(front) ? { kind: putKind(slug) } : null;
}

/** An edited note gets a new date in its name, so names are compared without it. */
const undated = (slug: string): string => gbrainSlug(slug).replace(/\/\d{4}-\d{2}-\d{2}-([^/]*)$/, "/$1");

/** gbrain keeps pages at the top of a source's folder; older versions also under .sources/<id>/. */
function pageRoots(folder: string): string[] {
  const nested = join(folder, ".sources");
  try {
    return [folder, ...readdirSync(nested, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(nested, e.name))];
  } catch {
    return [folder];
  }
}

/** Files in the note folders, ignored by Git or not, and marked ones anywhere else that Git sees. */
function markedFiles(folder: string): Array<{ file: string; slug: string; kind: NoteKind; sha?: string }> {
  const found: ReturnType<typeof markedFiles> = [];
  const seen = new Set<string>();
  const look = (root: string, file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const slug = relative(root, file).split(sep).join("/").slice(0, -3);
    const kind = kindOf(slug, frontMatter(file));
    if (kind) found.push({ file, slug, ...kind });
  };
  for (const root of pageRoots(folder)) {
    const pending = FOLDERS.map((name) => join(root, name)).filter((dir) => lstatSync(dir, { throwIfNoEntry: false })?.isDirectory());
    while (pending.length > 0) {
      const dir = pending.pop()!;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const file = join(dir, e.name);
        if (e.isDirectory()) pending.push(file);
        else if (e.isFile() && e.name.endsWith(".md")) look(root, file);
      }
    }
  }
  for (const path of (git(folder, ["grep", "-l", "-z", "--untracked", "-E", "-e", MARKS, "--", "*.md"]) ?? "").split("\0").filter(Boolean)) {
    const file = join(folder, path);
    if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) look(folder, file);
  }
  return found.sort((a, b) => a.file.localeCompare(b.file));
}

/** The slugs of every file Git sees in a folder, so a page of a real file is never named. */
function fileSlugs(folder: string): Set<string> | null {
  const files = git(folder, ["ls-files", "-co", "-z"]);
  return files === null ? null : new Set(files.split("\0").map(gbrainSlug));
}

/** Every commit that touched a note folder, and which of them a remote has. Null when Git did not answer. */
function noteCommits(folder: string): { byPath: Map<string, string[]>; pushed: Set<string> } | null {
  const paths = [...FOLDERS, ".sources"];
  const log = git(folder, ["log", "--all", "--full-history", "--no-renames", "--diff-filter=AM", "--relative", "-z", "--format=%x01%H", "--name-only", "--", ...paths]);
  const pushed = git(folder, ["rev-list", "--remotes", "--full-history", "--", ...paths]);
  if (log === null || pushed === null) return null;
  const byPath = new Map<string, string[]>();
  let commit = "";
  for (const part of log.split("\0")) {
    for (const piece of part.split("\n")) {
      if (piece.startsWith("\x01")) commit = piece.slice(1);
      else if (piece) byPath.set(piece, [...(byPath.get(piece) ?? []), commit]);
    }
  }
  return { byPath, pushed: new Set(pushed.split("\n").filter(Boolean)) };
}

/** Notes that were committed in the project and are gone from its folder now. */
function pastNotes(folder: string, commits: NonNullable<ReturnType<typeof noteCommits>>): PastNote[] | null {
  const byCommit = new Map<string, string[]>();
  for (const [path, list] of commits.byPath) {
    if (!path.endsWith(".md") || existsSync(join(folder, path))) continue;
    const slug = path.replace(/^\.sources\/[^/]+\//, "");
    if (!FOLDERS.includes(slug.split("/")[0])) continue;
    byCommit.set(list[0], [...(byCommit.get(list[0]) ?? []), path]);
  }
  const past: PastNote[] = [];
  for (const [commit, paths] of byCommit) {
    const r = spawnSync("git", ["-C", folder, "grep", "-l", "-z", "-E", "-e", MARKS, commit, "--", ...paths.map((p) => `:(literal)${p}`)], {
      encoding: "utf-8", timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
    });
    if (r.status !== 0 && r.status !== 1) return null;
    for (const hit of r.stdout.split("\0").filter(Boolean)) {
      const path = hit.slice(commit.length + 1);
      past.push({ folder, path, commit, pushed: commits.byPath.get(path)!.some((c) => commits.pushed.has(c)) });
    }
  }
  return past.sort((a, b) => a.path.localeCompare(b.path));
}

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

export function findNotesInProjects(opts: CheckOptions): NoteCheck {
  const { env, saved } = opts;
  const check: NoteCheck = { notes: [], past: [], settings: [], asked: false, unchecked: [], again: false };
  const unanswered = (what: string) => {
    check.unchecked.push(what);
    check.again = true;
  };
  const thin = isThinClient(env);
  const answer = thin || opts.brain === "none" ? "none" : opts.brain === "ask" ? readSources(env) : null;
  if (answer === "none") check.again = true;
  check.asked = Array.isArray(answer);
  if (answer === null) unanswered("gbrain did not list its sources, so its code sources were not looked at (its database may be in use by an open agent session)");
  const sources: GbrainSourceRow[] = Array.isArray(answer) ? answer : [];
  const code = sources.filter(isCodeSource);

  const run: GbrainRun = (args) => {
    const r = spawnGbrain(args, { baseEnv: env, timeout: 60_000, announce: false });
    return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
  };
  const lookups: LandingLookups = gbrainLookups(run);
  const target = noteSource(env);

  const entries = Object.entries(saved.sessions);
  const hashes = new Set(entries.map(([, e]) => e.content_sha256).filter(Boolean));
  const names = new Map<string, boolean>();
  const slugsSaved = new Set(entries.map(([, e]) => gbrainSlug(e.page_slug ?? "")));
  const codeIds = new Set(code.map((row) => row.id));
  for (const [path, e] of entries) {
    if (!e.page_slug) continue;
    const moved = !!e.source_id && !codeIds.has(e.source_id) && !e.source_id.startsWith("gstack-code-") && (e.status === "ingested" || e.status === "imported_unverified");
    names.set(undated(e.page_slug), names.get(undated(e.page_slug)) || moved || existsSync(path));
  }
  const isSafe = (slug: string): boolean => names.get(undated(slug)) === true || (!codeIds.has(target) && !!lookups.list(target)?.has(gbrainSlug(slug)));

  const folders = new Map<string, string[]>();
  const addFolder = (folder: string, id?: string) => {
    if (!existsSync(folder)) return;
    const ids = folders.get(real(folder)) ?? [];
    folders.set(real(folder), id && !ids.includes(id) ? [...ids, id] : ids);
  };
  for (const row of code) if (row.local_path) addFolder(row.local_path, row.id);
  for (const folder of opts.folders) if (code.some((row) => row.local_path && real(row.local_path) === real(folder)) || isCodeProject(folder)) addFolder(folder);
  if (sources.length > 0) {
    const problem = sharedFolderProblem(sources, env);
    if (problem) {
      check.settings.push(problem);
      addFolder(sharedPageFolder(env)!);
    }
    const own = sources.find((row) => row.id === "default");
    if (own && isCodeSource(own)) {
      check.settings.push(`gbrain source default is the code project ${own.local_path}, so gstack does not save notes there. Give it a folder of its own, outside any project: gbrain sources set-path default <folder>`);
    }
  }

  const listed = code.filter((row) => opts.pages === "all" || opts.pages.includes(row.id!));
  const seenHistory = new Set<string>();
  const byPage = new Set<string>();
  for (const [folder, ids] of folders) {
    const files = markedFiles(folder);
    const common = files.length > 0 || opts.history ? git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim() : undefined;
    const commits = common ? noteCommits(folder) : undefined;
    if (commits === null) check.unchecked.push(`Git did not answer for ${folder}, so its history was not looked through`);
    for (const f of files) {
      const path = relative(folder, f.file).split(sep).join("/");
      const at = commits?.byPath.get(path);
      const state = at ? (at.some((c) => commits!.pushed.has(c)) ? "pushed" : "committed") : "not committed";
      const source = ids.find((id) => lookups.list(id)?.has(gbrainSlug(f.slug))) ?? null;
      if (source) byPage.add(`${source}\n${gbrainSlug(f.slug)}`);
      check.notes.push({
        kind: f.kind, file: f.file, slug: f.slug, source, folder, git: state,
        mine: state === "not committed" || hashes.has(f.sha) || names.has(undated(f.slug)),
        safe: isSafe(f.slug),
      });
    }
    if (opts.history && commits && common && !seenHistory.has(common)) {
      seenHistory.add(common);
      const past = pastNotes(folder, commits);
      if (past === null) check.unchecked.push(`Git did not answer for ${folder}, so its history was not looked through`);
      else check.past.push(...past);
    }
  }

  let reads = 0;
  for (const row of listed) {
    const source = row.id!;
    const slugs = lookups.list(source);
    if (!slugs) {
      unanswered(`gbrain did not list the pages of source ${source} (it can't before version 0.46.25)`);
      continue;
    }
    const left = [...slugs].filter((slug) => FOLDERS.includes(slug.split("/")[0]) && !byPage.has(`${source}\n${slug}`));
    const real = left.length > 0 && row.local_path ? fileSlugs(row.local_path) : null;
    for (const slug of left) {
      if (real?.has(slug) || (row.local_path && existsSync(join(row.local_path, `${slug}.md`)))) continue;
      let kind: NoteKind | null = slugsSaved.has(slug) ? "note" : null;
      if (!kind) {
        if (reads++ >= MAX_PAGE_READS) {
          unanswered(`more pages of source ${source} than this check reads at once`);
          break;
        }
        const r = run(["get", slug, "--source-id", source, "--json"]);
        let page: { frontmatter?: Record<string, unknown>; source_kind?: unknown };
        try {
          page = JSON.parse(r.status === 0 ? r.stdout : "");
        } catch {
          unanswered(`gbrain did not show page ${slug} of source ${source}`);
          continue;
        }
        const sha = page.frontmatter?.gstack_content_sha256;
        if (typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha)) kind = "note";
        else if ((page.source_kind ?? page.frontmatter?.source_kind) === "put_page") kind = putKind(slug);
        else continue;
      }
      check.again = true;
      check.notes.push({ kind, file: null, slug, source, folder: row.local_path ?? "", git: "no file", mine: true, safe: isSafe(slug) });
    }
  }
  return check;
}

export type NoteLevel = "clean" | "warn" | "error";

/** A person's own notes are an error until they are gone; what may be somebody's on purpose is a warning. */
export function noteLevel(check: NoteCheck): NoteLevel {
  if (check.notes.some((n) => n.kind === "note" && n.mine)) return "error";
  return check.notes.length + check.past.length + check.settings.length + check.unchecked.length > 0 ? "warn" : "clean";
}

export function noteSummary(check: NoteCheck): string {
  const own = check.notes.filter((n) => n.kind === "note" && n.mine).length;
  const other = check.notes.length - own;
  const parts = [
    own > 0 ? `${own} private note(s) of yours are in a code project` : "",
    other > 0 ? `${other} page(s) in a code project may be private notes` : "",
    check.past.length > 0 ? `${check.past.length} note(s) are in a project's Git history` : "",
    check.settings.length > 0 ? "a gbrain setting points your notes at a code project" : "",
    check.unchecked.length > 0 ? "not everything could be checked" : "",
  ].filter(Boolean);
  if (parts.length > 0) return parts.join("; ");
  return check.again && !check.asked ? "no private notes found in the files of your code projects (gbrain was not asked)" : "no private notes found in your code projects";
}

/** One word a shell reads as it stands. */
const q = (text: string): string => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`);

function capped(lines: string[], limit: number): string[] {
  return lines.length <= limit ? lines : [...lines.slice(0, limit), `  and ${lines.length - limit} more: gstack-gbrain-sync --check-notes`];
}

/** What the person reads: each note, then only the steps that apply to these. */
export function describeNotes(check: NoteCheck, limit = Infinity): string[] {
  const out: string[] = [];
  const line = (n: FoundNote): string[] => [
    `  ${n.file ?? `page ${n.slug}, source ${n.source}`}  (${n.git === "no file" ? "only in the brain" : n.git}${n.safe ? "" : "; no other copy found"})`,
    `      remove: ${n.source ? `gbrain delete ${q(n.slug)} --source-id ${q(n.source)} ${n.file ? "--force" : "--purge --dry-run"}` : `rm ${q(n.file!)}`}`,
  ];
  const section = (title: string, notes: FoundNote[]) => {
    if (notes.length === 0) return;
    out.push(title);
    const entries = notes.map((n) => line(n).join("\n"));
    out.push(...capped(entries, limit), "");
  };
  section("Private notes of yours that gstack saved in a code project:", check.notes.filter((n) => n.kind === "note" && n.mine));
  section("Notes that gstack saved, committed in a code project. This machine has no record of them, so they may be a teammate's. Ask before you remove one:", check.notes.filter((n) => n.kind === "note" && !n.mine));
  section("Pages saved in a code project with gbrain put, as gstack's skills did. Read each one first; you may have wanted it there:", check.notes.filter((n) => n.kind !== "note"));
  if (check.past.length > 0) {
    out.push("Notes that are gone from the folder but still in the project's Git history or on another branch:");
    out.push(...capped(check.past.map((p) => `  ${p.path}  (${p.pushed ? "pushed" : "not pushed"}, commit ${p.commit.slice(0, 10)}, ${p.folder})`), limit), "");
  }
  if (check.notes.length > 0) {
    out.push("gstack deletes none of them. What to do:");
    if (check.notes.some((n) => !n.safe)) {
      out.push("- Where no other copy was found, save one first: gbrain get <page> --source-id <source> > <a file outside the project>, or copy the file there.");
    }
    if (check.notes.some((n) => n.source && n.file)) out.push("- gbrain delete --force removes the page and its file. gbrain can bring them back for 72 hours.");
    if (check.notes.some((n) => !n.file)) out.push("- For a page that is only in the brain, gbrain delete --purge --dry-run removes nothing: it prints the command that removes the page for good. Run that one.");
    if (check.notes.some((n) => n.file)) out.push("- To keep one in the project, take the line gstack_content_sha256: or source_kind: out of its file.");
    if (check.notes.some((n) => n.git === "committed" || n.git === "pushed")) out.push("- Then commit the removal.");
  }
  const committed = [...check.notes, ...check.past.map((p) => ({ git: p.pushed ? "pushed" : "committed" }))];
  if (committed.some((n) => n.git === "committed")) {
    out.push("- A committed note stays in Git's history after you remove it. Before you push, take it out: git filter-repo --invert-paths --path <path in the project>");
  }
  if (committed.some((n) => n.git === "pushed")) {
    out.push(
      "- A pushed note can be read by everyone who can read the repository, also after you remove it. Treat what it says as seen: change any password or key in it.",
      "  To take it out of the history: git filter-repo --invert-paths --path <path in the project>, then git push --force. That rewrites commits other people may have, so agree on it first. Forks, pull requests and copies keep the text.",
    );
  }
  for (const s of check.settings) out.push(s);
  for (const u of check.unchecked) out.push(`Not checked: ${u}.`);
  if (check.unchecked.length > 0) out.push("Check again with: gstack-gbrain-sync --check-notes");
  while (out.at(-1) === "") out.pop();
  return out;
}
