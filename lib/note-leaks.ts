/**
 * Finds a person's private notes inside code projects, where older versions of
 * gstack let gbrain put them. Read-only: it names each one and says what to
 * do, and the person deletes.
 *
 * A file counts only with a line in its front matter that gstack or gbrain
 * wrote into it, never because of its name or place alone:
 *   - `gstack_content_sha256: <64 hex>`: a note or session that
 *     gstack-memory-ingest saved;
 *   - `source_kind: put_page` (or `mcp:put_page`): a page somebody saved with `gbrain put`, which
 *     gstack's skills once ran inside the project.
 * Taking that line out of a file is how a person keeps it. A page without a
 * file has no name to go by either, so one in a note folder of a code source is
 * named as one to read: older gbrains marked no page saved with put.
 */

import { spawnSync } from "child_process";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "fs";
import { join, relative, resolve, sep } from "path";
import { spawnGbrain } from "./gbrain-exec";
import type { GbrainSourceRow } from "./gbrain-sources";
import { gbrainLookups, gbrainSlug, type GbrainRun, type LandingLookups } from "./memory-ingest-landing";
import { isCodeSource, isThinClient, noteSource, PAGE_FOLDERS, placeProblem, readSources, sharedFolderProblem, sharedPageFolder, SKILL_FOLDERS } from "./note-source";

const NOTE_MARK = /^gstack_content_sha256: ['"]?([0-9a-f]{64})['"]?\s*$/m;
const PUT_KIND = /^(mcp:)?put_page$/;
const PUT_MARK = /^source_kind: ['"]?(mcp:)?put_page['"]?\s*$/m;
const MARKS = "^(gstack_content_sha256: ['\"]?[0-9a-f]{64}|source_kind: ['\"]?(mcp:)?put_page)['\"]?[[:space:]]*$";
/** Pages this machine has no record of are read one at a time. The rest is said to be unchecked. */
const MAX_PAGE_READS = 60;
const GIT_TIMEOUT_MS = 60_000;

/** The part of gstack-memory-ingest's state this reads. */
export interface SavedNotes {
  sessions: Record<string, { page_slug?: string; source_id?: string; content_sha256?: string }>;
}

/** A note gstack-memory-ingest saved; a `gbrain put` page in a folder of gstack's skills; one anywhere else, or that only may be one. */
type NoteKind = "note" | "skill" | "put";

export interface FoundNote {
  kind: NoteKind;
  /** Absolute path in the project, or null when only the page is left. */
  file: string | null;
  slug: string;
  /** The code source whose page has this file as its own, or null: then only the file is to be removed. */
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
  /** gbrain listed its sources, so `settings` and `places` are complete. */
  asked: boolean;
  /** Sources that notes can be saved in. */
  places: string[];
  /** What could not be checked. `lasting`: the next sync can't either. */
  unchecked: Array<{ what: string; lasting: boolean }>;
  /** Code sources without a page of a note, and Git folders whose history was looked through: a later sync need not look again. */
  pagesDone: string[];
  historyDone: string[];
}

export interface CheckOptions {
  env?: NodeJS.ProcessEnv;
  saved: SavedNotes;
  /** Code projects known besides gbrain's sources (earlier syncs, the current one). */
  folders: string[];
  /** Without a local brain, or while it can't answer, only files and Git history are looked at. */
  brain: "ask" | "none" | "unavailable";
  /** Code sources whose pages, and Git folders whose history, were looked at before. Files are looked at every time. */
  skipPages?: string[];
  skipHistory?: string[];
}

function git(folder: string, args: string[], input?: string): string | null {
  const r = spawnSync("git", ["-C", folder, "-c", "core.quotePath=false", ...args], {
    encoding: "utf-8", input, timeout: GIT_TIMEOUT_MS, maxBuffer: 512 * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"],
  });
  return r.status === 0 ? r.stdout : null;
}

const FRONT_MATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/;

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
    return FRONT_MATTER.exec(text)?.[1] ?? "";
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

/** gbrain keeps a source's pages at the top of its folder, and those of a source without a folder under .sources/<id>/ of another. */
function pageRoots(folder: string): Array<{ root: string; owner: string | null }> {
  const nested = join(folder, ".sources");
  const top = { root: folder, owner: null };
  if (!lstatSync(nested, { throwIfNoEntry: false })?.isDirectory()) return [top];
  try {
    return [top, ...readdirSync(nested, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => ({ root: join(nested, e.name), owner: e.name }))];
  } catch {
    return [top];
  }
}

/** Files Git sees (or also those it ignores) whose text has a line like `pattern`. Null when Git did not answer. */
function grepFiles(folder: string, pattern: string, ignored = false): string[] | null {
  const r = spawnSync("git", ["-C", folder, "grep", "-l", "-z", "--untracked", ...(ignored ? ["--no-exclude-standard"] : []), "-E", "-e", pattern, "--", "*.md", "*.mdx"], {
    encoding: "utf-8", timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
  });
  return r.status === 0 || r.status === 1 ? r.stdout.split("\0").filter(Boolean) : null;
}

/** Hebrew points and emoji variation marks: newer gbrains leave them out of a page's name. */
const NOT_IN_PAGE_NAMES = /[\u0591-\u05c7\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;

interface MarkedFile {
  file: string;
  slug: string;
  /** The source whose .sources folder it is in. */
  owner: string | null;
  kind: NoteKind;
  sha?: string;
}

/** Files in the note folders, ignored by Git or not, and marked ones anywhere else that Git sees. */
function markedFiles(folder: string, inGit: boolean): { found: MarkedFile[]; complete: boolean } {
  const found: MarkedFile[] = [];
  const seen = new Set<string>();
  const look = (root: string, owner: string | null, file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const slug = relative(root, file).split(sep).join("/").slice(0, -3);
    const kind = kindOf(slug, frontMatter(file));
    if (kind) found.push({ file, slug, owner, ...kind });
  };
  for (const { root, owner } of pageRoots(folder)) {
    const pending = PAGE_FOLDERS.map((name) => join(root, name)).filter((dir) => lstatSync(dir, { throwIfNoEntry: false })?.isDirectory());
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
        else if (e.isFile() && e.name.endsWith(".md")) look(root, owner, file);
      }
    }
  }
  const elsewhere = inGit ? grepFiles(folder, MARKS) : [];
  for (const path of elsewhere ?? []) {
    const file = join(folder, path);
    const nested = /^\.sources\/([^/]+)\//.exec(path);
    if (path.endsWith(".md") && lstatSync(file, { throwIfNoEntry: false })?.isFile()) look(nested ? join(folder, ".sources", nested[1]) : folder, nested?.[1] ?? null, file);
  }
  return { found: found.sort((a, b) => a.file.localeCompare(b.file)), complete: elsewhere !== null };
}

/**
 * The files gbrain can keep a page in, by the page's name: gbrain changes a
 * file's name into a page name, so two files can share one, and a `slug:` line
 * in a file names its page. Deleting the page would delete such a file. Null
 * when Git did not answer.
 */
function filesByPage(folder: string): Map<string, string[]> | null {
  const files = git(folder, ["ls-files", "-co", "-z"]);
  const named = grepFiles(folder, "^slug:", true);
  if (files === null || named === null) return null;
  const pages = new Map<string, string[]>();
  const add = (name: string, path: string) => {
    for (const slug of new Set([gbrainSlug(name), gbrainSlug(name.normalize("NFD").replace(NOT_IN_PAGE_NAMES, ""))])) {
      if (!pages.get(slug)?.includes(path)) pages.set(slug, [...(pages.get(slug) ?? []), path]);
    }
  };
  for (const path of files.split("\0").filter(Boolean)) add(path, path);
  for (const path of named) {
    const slug = /^slug:\s*("[^"]*"|'[^']*'|.*?)\s*(\s#.*)?$/m.exec(frontMatter(join(folder, path)))?.[1].replace(/^['"]|['"]$/g, "");
    if (slug) add(slug.replace(/^\.?\//, ""), path);
  }
  return pages;
}

/** Every commit that touched a note folder or one of the found files, and which of them a remote has. Null when Git did not answer. */
function noteCommits(folder: string, found: string[]): { byPath: Map<string, string[]>; pushed: Set<string> } | null {
  const paths = [...PAGE_FOLDERS, ".sources", ...found.filter((path) => path !== ".sources" && !PAGE_FOLDERS.includes(path.split("/")[0]))].map((path) => `:(literal)${path}`);
  const log = git(folder, ["log", "--all", "--full-history", "--no-renames", "--diff-filter=AM", "--relative", "-z", "--format=%x01%H", "--name-only", "--", ...paths]);
  const pushed = git(folder, ["rev-list", "--remotes", "--full-history", "--", ...paths]);
  if (log === null || pushed === null) return null;
  const byPath = new Map<string, string[]>();
  let commit = "";
  let first = false;
  for (const part of log.split("\0")) {
    if (/^\x01[0-9a-f]{40,64}$/.test(part)) {
      commit = part.slice(1);
      first = true;
      continue;
    }
    const path = first ? part.replace(/^\n/, "") : part;
    first = false;
    if (path) byPath.set(path, [...(byPath.get(path) ?? []), commit]);
  }
  return { byPath, pushed: new Set(pushed.split("\n").filter(Boolean)) };
}

/** The front matter of files in Git's history, each named as commit:./path. */
function pastFrontMatter(folder: string, names: string[]): Map<string, string> | null {
  const r = spawnSync("git", ["-C", folder, "cat-file", "--batch"], {
    input: names.map((name) => `${name}\n`).join(""), timeout: GIT_TIMEOUT_MS, maxBuffer: 512 * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"],
  });
  if (r.status !== 0) return null;
  const front = new Map<string, string>();
  let at = 0;
  for (const name of names) {
    const end = r.stdout.indexOf(10, at);
    const size = Number(/ blob (\d+)$/.exec(r.stdout.toString("utf-8", at, end))?.[1] ?? NaN);
    at = end + 1;
    if (Number.isNaN(size)) continue;
    front.set(name, FRONT_MATTER.exec(r.stdout.toString("utf-8", at, at + Math.min(size, 64 * 1024)))?.[1] ?? "");
    at += size + 1;
  }
  return front;
}

/** Notes that were committed in the project and are gone from its folder now. */
function pastNotes(folder: string, commits: NonNullable<ReturnType<typeof noteCommits>>): PastNote[] | null {
  const byCommit = new Map<string, string[]>();
  for (const [path, list] of commits.byPath) {
    if (!path.endsWith(".md") || existsSync(join(folder, path))) continue;
    const slug = path.replace(/^\.sources\/[^/]+\//, "");
    if (!PAGE_FOLDERS.includes(slug.split("/")[0])) continue;
    byCommit.set(list[0], [...(byCommit.get(list[0]) ?? []), path]);
  }
  const past: PastNote[] = [];
  for (const [commit, paths] of byCommit) {
    const r = spawnSync("git", ["-C", folder, "grep", "-l", "-z", "-E", "-e", MARKS, commit, "--", ...paths.map((p) => `:(literal)${p}`)], {
      encoding: "utf-8", timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
    });
    if (r.status !== 0 && r.status !== 1) return null;
    const hits = r.stdout.split("\0").filter((hit) => hit && !hit.includes("\n")).map((hit) => hit.slice(commit.length + 1));
    const front = hits.length > 0 ? pastFrontMatter(folder, hits.map((path) => `${commit}:./${path}`)) : new Map<string, string>();
    if (!front) return null;
    for (const path of hits) {
      if (!kindOf(path, front.get(`${commit}:./${path}`) ?? "")) continue;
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
  const check: NoteCheck = { notes: [], past: [], settings: [], asked: false, places: [], unchecked: [], pagesDone: [], historyDone: [] };
  const unanswered = (what: string, lasting = false) => check.unchecked.push({ what, lasting });
  const answer = isThinClient(env) || opts.brain === "none" ? "none" : opts.brain === "ask" ? readSources(env) : null;
  check.asked = Array.isArray(answer);
  if (answer === null) unanswered("gbrain did not list its sources, so its code sources were not looked at (its database may be in use by an open agent session)");
  const sources: GbrainSourceRow[] = Array.isArray(answer) ? answer : [];
  const code = sources.filter(isCodeSource);
  const codeIds = new Set(code.map((row) => row.id));

  const run: GbrainRun = (args) => {
    const r = spawnGbrain(args, { baseEnv: env, timeout: 60_000, announce: false });
    return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
  };
  const lookups: LandingLookups = gbrainLookups(run);
  const target = noteSource(env);
  /** Seen there just now, in a source that is not a code project. */
  const holds = (source: string | undefined, slug: string): boolean =>
    !!source && check.asked && !codeIds.has(source) && !!lookups.list(source)?.has(gbrainSlug(slug));

  const entries = Object.entries(saved.sessions).filter(([, e]) => e.page_slug);
  const hashes = new Set(entries.map(([, e]) => e.content_sha256).filter(Boolean));
  const byName = new Map<string, typeof entries>();
  for (const entry of entries) {
    const name = undated(entry[1].page_slug!);
    byName.set(name, [...(byName.get(name) ?? []), entry]);
  }
  const slugsSaved = new Set(entries.map(([, e]) => gbrainSlug(e.page_slug!)));
  const isSafe = (kind: NoteKind, slug: string): boolean =>
    holds(target, slug) || (kind === "note" && (byName.get(undated(slug)) ?? []).some(([path, e]) => existsSync(path) || holds(e.source_id, e.page_slug!)));

  const folders = new Map<string, string[]>();
  const addFolder = (folder: string, id?: string) => {
    if (!existsSync(folder)) return;
    const ids = folders.get(real(folder)) ?? [];
    folders.set(real(folder), id && !ids.includes(id) ? [...ids, id] : ids);
  };
  for (const row of code) if (row.local_path) addFolder(row.local_path, row.id);
  for (const folder of opts.folders) addFolder(folder);
  if (check.asked) {
    for (const id of new Set(["default", target])) {
      const problem = placeProblem(id, sources, { env, writesFile: true });
      if (problem && !check.settings.includes(problem)) check.settings.push(problem);
    }
    const shared = sources.some((row) => !row.local_path && sharedFolderProblem(row.id!, sources, { env, writesFile: true })) ? sharedPageFolder(env) : null;
    if (shared) addFolder(shared);
    check.places = sources.filter((row) => !codeIds.has(row.id) && (row.local_path || !shared)).map((row) => row.id!);
  }

  const pagesOf = new Map<string, ReturnType<typeof filesByPage>>();
  const filesOfPage = (folder: string) => {
    if (!pagesOf.has(folder)) pagesOf.set(folder, filesByPage(folder));
    return pagesOf.get(folder)!;
  };
  const seenHistory = new Set(opts.skipHistory ?? []);
  const byPage = new Set<string>();
  const holders = new Set<string>();
  for (const [folder, ids] of folders) {
    const gitDir = git(folder, ["rev-parse", "--git-common-dir"])?.trim();
    const common = gitDir && real(resolve(folder, gitDir));
    const { found, complete } = markedFiles(folder, !!common);
    if (!complete) unanswered(`Git did not answer for ${folder}, so only its note folders were looked at`);
    const pathOf = (f: MarkedFile) => relative(folder, f.file).split(sep).join("/");
    const lookBack = !!common && !seenHistory.has(common);
    const commits = common && (found.length > 0 || lookBack) ? noteCommits(folder, found.map(pathOf)) : undefined;
    for (const f of found) {
      const path = pathOf(f);
      const at = commits?.byPath.get(path);
      const slug = gbrainSlug(f.slug);
      const candidates = f.owner === null ? ids : ids.filter((id) => id === f.owner);
      const holder = candidates.find((id) => lookups.list(id)?.has(slug)) ?? null;
      const own = holder && (filesOfPage(folder)?.get(slug) ?? [""]).every((other) => other === path);
      if (holder) {
        byPage.add(`${holder}\n${slug}`);
        holders.add(holder);
      }
      const state = at ? (at.some((c) => commits!.pushed.has(c)) ? "pushed" : "committed") : "not committed";
      check.notes.push({
        kind: f.kind, file: f.file, slug, source: own ? holder : null, folder, git: state,
        mine: state === "not committed" || hashes.has(f.sha) || byName.has(undated(f.slug)),
        safe: isSafe(f.kind, f.slug),
      });
    }
    const past = lookBack && commits ? pastNotes(folder, commits) : [];
    if (commits === null || !past) unanswered(`Git did not answer for ${folder}, so its history was not looked through`);
    else if (lookBack) {
      seenHistory.add(common);
      check.historyDone.push(common);
      check.past.push(...past);
    }
  }

  let reads = 0;
  for (const row of code) {
    const source = row.id!;
    if (opts.skipPages?.includes(source)) continue;
    const slugs = lookups.list(source);
    if (!slugs) {
      const cannot = run(["list", "--source-id", "gstack-capability-probe-0", "--limit", "1"]).status === 0;
      unanswered(`gbrain did not list the pages of source ${source}${cannot ? " (it can't before version 0.46.25)" : ""}`, cannot);
      continue;
    }
    const left = [...slugs].filter((slug) => PAGE_FOLDERS.includes(slug.split("/")[0]) && !byPage.has(`${source}\n${slug}`));
    const files = left.length > 0 && row.local_path && existsSync(row.local_path) ? filesOfPage(real(row.local_path)) : new Map<string, string[]>();
    if (!files) {
      unanswered(`Git did not answer for ${row.local_path}, so the pages of source ${source} were not looked at`);
      continue;
    }
    for (const slug of left) {
      if (files.has(slug)) continue;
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
        else kind = PUT_KIND.test(String(page.source_kind ?? page.frontmatter?.source_kind ?? "")) ? putKind(slug) : "put";
      }
      check.notes.push({ kind, file: null, slug, source, folder: row.local_path ?? "", git: "no file", mine: true, safe: isSafe(kind, slug) });
    }
    if (left.length === 0 && !holders.has(source)) check.pagesDone.push(source);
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
  return !check.asked ? "no private notes found in the files of your code projects (gbrain was not asked)" : "no private notes found in your code projects";
}

/** Names come from files anyone may have committed: a character that a terminal obeys or hides is written out. */
const shown = (text: string): string =>
  text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** One word for any shell, or null when a name holds more than letters, digits, spaces and plain signs. cmd.exe knows only double quotes. */
const QUOTE = process.platform === "win32" ? '"' : "'";
const q = (text: string): string | null => (/^[A-Za-z0-9_./:@+=-]+$/.test(text) ? text : /^[\p{L}\p{M}\p{N} _./:@+=,()\\-]+$/u.test(text) ? `${QUOTE}${text}${QUOTE}` : null);

function capped(lines: string[], limit: number): string[] {
  return lines.length <= limit ? lines : [...lines.slice(0, limit), `  and ${lines.length - limit} more: gstack-gbrain-sync --check-notes`];
}

/** What the person reads: each note, then only the steps that apply to these. */
export function describeNotes(check: NoteCheck, limit = Infinity): string[] {
  const out: string[] = [];
  const line = (n: FoundNote): string[] => {
    const name = n.file ?? `page ${n.slug}, source ${n.source}`;
    const words = n.source ? [q(n.slug), q(n.source)] : [q(n.file!)];
    const command = words.includes(null) ? null : n.source ? `gbrain delete ${words[0]} --source-id ${words[1]} ${n.file ? "--force" : "--purge --dry-run"}` : `rm ${words[0]}`;
    return [
      `  ${shown(name)}  (${n.git === "no file" ? "only in the brain" : n.git}${n.safe ? "" : "; no other copy found"})`,
      command ? `      remove: ${command}` : "      remove it by hand: its name holds signs that a shell may read as a command, so there is none to copy",
    ];
  };
  const section = (title: string, notes: FoundNote[]) => {
    if (notes.length === 0) return;
    out.push(title);
    const entries = notes.map((n) => line(n).join("\n"));
    out.push(...capped(entries, limit), "");
  };
  section("Private notes of yours that gstack saved in a code project:", check.notes.filter((n) => n.kind === "note" && n.mine));
  section("Notes that gstack saved, committed in a code project. This machine has no record of them, so they may be a teammate's. Ask before you remove one:", check.notes.filter((n) => n.kind === "note" && !n.mine));
  section("Pages in a code project that look like notes saved with gbrain put, as gstack's skills did. Read each one first; you may have wanted it there:", check.notes.filter((n) => n.kind !== "note"));
  if (check.past.length > 0) {
    out.push("Notes that are gone from the folder but still in the project's Git history or on another branch:");
    out.push(...capped(check.past.map((p) => `  ${shown(p.path)}  (${p.pushed ? "pushed" : "not pushed"}, commit ${p.commit.slice(0, 10)}, ${shown(p.folder)})`), limit), "");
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
  for (const s of check.settings) out.push(shown(s));
  for (const u of check.unchecked) out.push(`Not checked: ${shown(u.what)}.`);
  if (check.unchecked.length > 0) out.push("Check again with: gstack-gbrain-sync --check-notes");
  while (out.at(-1) === "") out.pop();
  return out;
}
