/**
 * Private notes stay out of code projects: where gstack saves them
 * (lib/note-source), and what finds the ones an older version left in a
 * project (lib/note-leaks, `gstack-gbrain-sync --check-notes`, the upgrade).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { installFakeBrain } from "./helpers/fake-gbrain-brain";
import { describeNotes, findNotesInProjects, noteLevel, type CheckOptions } from "../lib/note-leaks";
import { isCodeProject, refuseNoteSource, savedInProject } from "../lib/note-source";

const ROOT = join(import.meta.dir, "..");
const SHA = "a".repeat(64);
const NOTE = `---\ntitle: pricing\ngstack_content_sha256: ${SHA}\n---\n\nWe charge more in March.\n`;
const PUT = "---\ntitle: retro\nsource_kind: put_page\n---\n\nWeek 12.\n";
const CODE = "gstack-code-proj-1234abcd";

let home: string;
let project: string;
let env: Record<string, string>;
let brain: ReturnType<typeof installFakeBrain>;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "gstack-note-leaks-")));
  brain = installFakeBrain(home);
  mkdirSync(join(home, ".gstack"));
  mkdirSync(join(home, ".gbrain"));
  writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify({ engine: "pglite", database_path: join(home, "brain") }));
  env = {
    HOME: home, GSTACK_HOME: join(home, ".gstack"), TMPDIR: home,
    PATH: `${brain.binDir}:${dirname(process.execPath)}:/usr/bin:/bin`,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
  };
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = t\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
  project = join(home, "proj");
  git("init", "-q", project);
  put("src/a.ts", "export const a = 1;\n");
  put("README.md", "# proj\n");
  commit("first");
  setBrain({});
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function git(...args: string[]): string {
  const r = spawnSync("git", args, { env, cwd: existsSync(project) ? project : home, encoding: "utf-8", timeout: 20_000 });
  expect([r.status, r.stderr && r.status]).toEqual([0, r.stderr ? 0 : ""]);
  return r.stdout;
}
function put(path: string, body: string): string {
  const file = join(project, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  return file;
}
function commit(message: string): void {
  git("add", "-A");
  git("commit", "-qm", message);
}
function push(): void {
  git("init", "-q", "--bare", join(home, "remote.git"));
  git("remote", "add", "origin", join(home, "remote.git"));
  git("push", "-q", "-u", "origin", "main");
}
function setBrain(over: { sources?: object; pages?: object; repo_path?: string; put_folder?: string }): void {
  writeFileSync(brain.brainFile, JSON.stringify({ pages: {}, sources: { default: { federated: true }, [CODE]: { federated: true, local_path: project, strategy: "code" } }, ...over }));
}
const find = (over: Partial<CheckOptions> = {}) =>
  findNotesInProjects({ env, saved: { sessions: {} }, folders: [], brain: "ask", ...over });
const names = (check: ReturnType<typeof find>) => check.notes.map((n) => [n.kind, n.slug, n.git]);
function sync(...args: string[]) {
  const r = spawnSync(process.execPath, [join(ROOT, "bin", "gstack-gbrain-sync.ts"), ...args], { env, cwd: project, encoding: "utf-8", timeout: 60_000 });
  return { status: r.status, out: r.stdout + r.stderr };
}

describe.skipIf(process.platform === "win32")("finding notes in a code project", () => {
  test("names a file only by the line gstack or gbrain wrote in its front matter", () => {
    put("ceo-plans/acme/pricing.md", NOTE);
    put("retros/week-12.md", PUT);
    put("notes/idea.md", PUT);
    put("ceo-plans/our-real-plan.md", "---\ntitle: plan\nowner: us\n---\n\nPart of the project.\n");
    put("learnings/how-to.md", "# Learnings\n");
    put("docs/format.md", `# Format\n\ngstack_content_sha256: ${SHA}\nsource_kind: put_page\n`);
    put("docs/short.md", "---\ngstack_content_sha256: abc123\n---\n");
    expect(names(find())).toEqual([
      ["note", "ceo-plans/acme/pricing", "not committed"],
      ["put", "notes/idea", "not committed"],
      ["skill", "retros/week-12", "not committed"],
    ]);
  });

  test("finds one that Git ignores", () => {
    put(".gitignore", "transcripts/\n");
    put("transcripts/claude/s.md", NOTE);
    expect(names(find())).toEqual([["note", "transcripts/claude/s", "not committed"]]);
  });

  test("says whether a note was committed or pushed, and finds one that is only in the history", () => {
    put("ceo-plans/acme/pushed.md", NOTE);
    put("ceo-plans/acme/gone.md", NOTE);
    commit("notes");
    push();
    rmSync(join(project, "ceo-plans/acme/gone.md"));
    put("ceo-plans/acme/committed.md", NOTE);
    commit("more");
    const check = find();
    expect(names(check)).toEqual([["note", "ceo-plans/acme/committed", "committed"], ["note", "ceo-plans/acme/pushed", "pushed"]]);
    expect(check.past.map((p) => [p.path, p.pushed])).toEqual([["ceo-plans/acme/gone.md", true]]);
    const text = describeNotes(check).join("\n");
    expect(text).toContain("git filter-repo --invert-paths --path");
    expect(text).toContain("can be read by everyone who can read the repository");
  });

  test("a committed note this machine did not save is a warning, its own one an error", () => {
    put("ceo-plans/acme/pricing.md", NOTE);
    commit("notes");
    expect(noteLevel(find())).toBe("warn");
    expect(noteLevel(find({ saved: { sessions: { x: { page_slug: "ceo-plans/acme/pricing", content_sha256: SHA, source_id: CODE } } } }))).toBe("error");
  });

  test("finds pages that are only in the brain, never the page of a real file", () => {
    put("retros/how-we-do-retros.md", "# How we do retros\n");
    commit("real file");
    setBrain({ pages: { [CODE]: {
      "ceo-plans/acme/pricing": { sha: SHA }, "retros/week-12": { sha: null, source_kind: "put_page" },
      "retros/how-we-do-retros": { sha: null, source_kind: "put_page" }, "retros/older": { sha: null }, "src-a-ts": { sha: null },
    } } });
    const check = find();
    expect(names(check)).toEqual([["note", "ceo-plans/acme/pricing", "no file"], ["skill", "retros/week-12", "no file"], ["put", "retros/older", "no file"]]);
    expect(describeNotes(check).join("\n")).toContain(`gbrain delete ceo-plans/acme/pricing --source-id ${CODE} --purge --dry-run`);
  });

  test("says how to remove each, and where no other copy exists", () => {
    put("ceo-plans/acme/a.md", NOTE);
    put("ceo-plans/acme/b c.md", NOTE);
    setBrain({ pages: { [CODE]: { "ceo-plans/acme/a": { sha: SHA } }, default: { "ceo-plans/acme/a": { sha: SHA } } } });
    const text = describeNotes(find()).join("\n");
    expect(text).toContain(`${project}/ceo-plans/acme/a.md  (not committed)\n      remove: gbrain delete ceo-plans/acme/a --source-id ${CODE} --force`);
    expect(text).toContain(`b c.md  (not committed; no other copy found)\n      remove: rm '${project}/ceo-plans/acme/b c.md'`);
  });

  test("never tells to delete a page that a real file shares", () => {
    put("retros/week-12.md", PUT);
    put("retros/Week 12.md", "# The project's own\n");
    put("retros/week-13.md", PUT);
    put("docs/thirteen.md", "---\nslug: retros/week-13\n---\n\nThe project's own.\n");
    put("retros/week-14.md", PUT);
    put("docs/fifteen.md", "---\nslug: retros/week-15 # the page's name\n---\n\nThe project's own.\n");
    put("retros/week-16.md", PUT);
    put("retros/week-17.md", PUT);
    put("docs/seventeen.md", "---\nslug: ./retros/week-17\n---\n\nThe project's own.\n");
    put("retros/week-18.md", PUT);
    put("docs/eighteen.md", "---\nslug: retros/week-18\n---\n\nThe project's own.\n");
    put(".gitignore", "eighteen.md\n");
    put("retros/🗂️ week 16.md", "# The project's own\n");
    setBrain({ pages: { [CODE]: Object.fromEntries(["12", "13", "14", "15", "16", "17", "18"].map((n) => [`retros/week-${n}`, { sha: null, source_kind: "put_page" }])) } });
    const text = describeNotes(find()).join("\n");
    expect(text.match(/remove: .*/g)).toEqual([
      `remove: rm ${project}/retros/week-12.md`,
      `remove: rm ${project}/retros/week-13.md`,
      `remove: gbrain delete retros/week-14 --source-id ${CODE} --force`,
      `remove: rm ${project}/retros/week-16.md`,
      `remove: rm ${project}/retros/week-17.md`,
      `remove: rm ${project}/retros/week-18.md`,
    ]);
  });

  test("a file's name can't add a line or a command to what the person reads", () => {
    put("ceo-plans/a\n      remove: rm -rf src\n.md", NOTE);
    put("ceo-plans/b\u001b[2K.md", NOTE);
    for (const name of ["c'$(id)", "d’; calc ;#", "e & calc", "f (2) é", "g,README.md"]) put(`ceo-plans/${name}.md`, NOTE);
    commit("notes");
    rmSync(join(project, "ceo-plans/b\u001b[2K.md"));
    commit("one gone");
    const text = describeNotes(find()).join("\n");
    expect(text).not.toMatch(/^ *remove: rm -rf/m);
    expect(text).not.toContain("\u001b");
    expect([...(text.match(/^ *remove: .*/gm) ?? [])]).toEqual(["f (2) é.md", "g,README.md.md"].map((name) => `      remove: rm '${project}/ceo-plans/${name}'`));
    expect(text.match(/remove it by hand/g)).toHaveLength(4);
  });

  test("a linked .sources folder in a project leads to no file outside it", () => {
    mkdirSync(join(home, "my-notes", "ceo-plans"), { recursive: true });
    writeFileSync(join(home, "my-notes", "ceo-plans", "pricing.md"), NOTE);
    symlinkSync("..", join(project, ".sources"));
    commit("link");
    expect(find().notes).toEqual([]);
  });

  test("a file in .sources belongs to the source of that name", () => {
    put(".sources/default/retros/week-12.md", PUT);
    setBrain({ pages: { [CODE]: { "retros/week-12": { sha: null, source_kind: "put_page" } } } });
    const check = find();
    expect(check.notes.map((n) => [n.file, n.source])).toEqual([
      [join(project, ".sources/default/retros/week-12.md"), null],
      [null, CODE],
    ]);
  });

  test("says another copy exists only when it is there now", () => {
    put("ceo-plans/acme/pricing.md", NOTE);
    const own = join(home, "own.md");
    const saved = { sessions: { [own]: { page_slug: "ceo-plans/acme/pricing", content_sha256: SHA, source_id: "default" } } };
    expect(find({ saved }).notes[0].safe).toBe(false);
    writeFileSync(own, "We charge more in March.\n");
    expect(find({ saved }).notes[0].safe).toBe(true);
  });

  test("looks through pages and history of a project it has not seen, not of one it has", () => {
    put("ceo-plans/acme/gone.md", NOTE);
    commit("note");
    rmSync(join(project, "ceo-plans"), { recursive: true });
    commit("gone");
    const first = find();
    expect(first.past).toHaveLength(1);
    expect(first.pagesDone).toEqual([CODE]);
    setBrain({ pages: { [CODE]: { "ceo-plans/acme/late": { sha: SHA } } } });
    const again = find({ skipPages: first.pagesDone, skipHistory: first.historyDone });
    expect([again.notes, again.past]).toEqual([[], []]);
    put("ceo-plans/acme/here.md", NOTE);
    setBrain({ pages: { [CODE]: { "ceo-plans/acme/here": { sha: SHA } } } });
    expect(find().pagesDone).toEqual([]);
    rmSync(join(project, "ceo-plans"), { recursive: true });
    setBrain({ pages: { [CODE]: { "ceo-plans/acme/late": { sha: SHA } } } });
    const other = find({ skipPages: ["another"], skipHistory: [join(home, "another", ".git")] });
    expect([other.notes.length, other.past.length]).toEqual([1, 1]);
    expect(other.pagesDone).toEqual([]);
  });

  test("a project stays one, however many notes ended up in it", () => {
    for (let i = 0; i < 12; i++) put(`transcripts/s${i}.md`, NOTE);
    expect(isCodeProject(project)).toBe(true);
    for (let i = 0; i < 5; i++) put(`docs/${i}.md`, "# doc\n");
    expect(isCodeProject(project)).toBe(false);
    put("package.json", "{}\n");
    expect(isCodeProject(project)).toBe(true);
    rmSync(join(project, "package.json"));
    rmSync(join(project, "src"), { recursive: true });
    expect(isCodeProject(project)).toBe(false);
    put("Dockerfile", "FROM scratch\n");
    expect(isCodeProject(project)).toBe(true);
  });

  test("a page hidden by a file of the same name is looked for again once the file is gone", () => {
    const file = put("ceo-plans/pricing.md", "# Pricing\n");
    setBrain({ pages: { [CODE]: { "ceo-plans/pricing": { sha: null } } } });
    const first = find();
    expect([first.notes, first.pagesDone]).toEqual([[], []]);
    rmSync(file);
    expect(names(find({ skipPages: first.pagesDone }))).toEqual([["put", "ceo-plans/pricing", "no file"]]);
  });

  test("history that Git can't read is said each time and looked at again", () => {
    writeFileSync(join(project, ".git", "refs", "heads", "broken"), `${"1".repeat(40)}\n`);
    const check = find();
    expect(check.historyDone).toEqual([]);
    expect(check.unchecked.map((u) => u.lasting)).toEqual([false]);
  });

  test("a folder of notes is not a code project", () => {
    const vault = join(home, "vault");
    git("init", "-q", vault);
    for (const name of ["one.md", "two.md"]) writeFileSync(join(vault, name), NOTE);
    writeFileSync(join(vault, "tidy.py"), "print(1)\n");
    git("-C", vault, "add", "-A");
    setBrain({ sources: { default: { federated: true }, vault: { federated: true, local_path: vault } }, pages: { vault: { one: { sha: SHA } } } });
    expect(isCodeProject(vault)).toBe(false);
    expect(isCodeProject(project)).toBe(true);
    expect(noteLevel(find())).toBe("clean");
  });

  test("names a gbrain setting that sends notes to the project", () => {
    setBrain({ sources: { default: { federated: true, local_path: project } } });
    expect(find().settings[0]).toContain("gbrain sources set-path default");
    setBrain({ repo_path: project });
    expect(find().settings[0]).toContain("gbrain config unset sync.repo_path");
  });

  test("still looks at files when gbrain does not answer, and says what was left out", () => {
    put("ceo-plans/acme/pricing.md", NOTE);
    env.FAKE_LIST_FAILS = "1";
    const check = find({ folders: [project] });
    expect(names(check)).toEqual([["note", "ceo-plans/acme/pricing", "not committed"]]);
    expect(check.unchecked).toHaveLength(1);
  });
});

describe.skipIf(process.platform === "win32")("telling the person", () => {
  test("--check-notes lists them, changes nothing and exits 1; clean exits 0", () => {
    expect(sync("--check-notes")).toEqual({ status: 0, out: "no private notes found in your code projects\n" });
    const file = put("ceo-plans/acme/pricing.md", NOTE);
    const r = sync("--check-notes");
    expect(r.status).toBe(1);
    expect(r.out).toContain(file);
    expect(readFileSync(file, "utf-8")).toBe(NOTE);
    expect(existsSync(join(home, ".gstack", ".gbrain-sync-state.json"))).toBe(false);
  }, 60_000);

  test("a sync ends with an error until the note is gone, and tells what may be on purpose once", () => {
    const file = put("ceo-plans/acme/pricing.md", NOTE);
    put("notes/idea.md", PUT);
    const run = () => sync("--incremental", "--no-code", "--no-memory");
    const first = run();
    expect(first.status).toBe(1);
    expect(first.out).toContain(file);
    expect(first.out).toContain("notes/idea.md");
    expect(first.out).toMatch(/ERR +notes /);
    const second = run();
    expect(second.status).toBe(1);
    expect(second.out).toContain(file);
    expect(second.out).not.toContain("notes/idea.md");
    rmSync(file);
    const third = run();
    expect(third.status).toBe(0);
    expect(third.out).toMatch(/OK +notes /);
    const state = JSON.parse(readFileSync(join(home, ".gstack", ".gbrain-sync-state.json"), "utf-8"));
    expect(state.notes_check.places).toEqual(["default"]);
  }, 120_000);

  test("the command a sync prints to look again works as printed, in any folder", () => {
    const file = put("ceo-plans/acme/pricing.md", NOTE);
    const printed = /again with: (.* --check-notes)\)/.exec(sync("--incremental", "--no-code", "--no-memory").out)?.[1];
    const r = spawnSync("bash", ["-c", printed ?? "false"], { env, cwd: home, encoding: "utf-8", timeout: 60_000 });
    expect(r.stdout).toContain(file);
    expect(r.status).toBe(1);
  }, 120_000);

  test("the upgrade says it once per run and is silent when there is nothing", () => {
    const upgrade = () => {
      const r = spawnSync("bash", [join(ROOT, "gstack-upgrade", "migrations", "v1.116.2.0.sh")], { env, cwd: home, encoding: "utf-8", timeout: 60_000 });
      return { status: r.status, out: r.stdout + r.stderr };
    };
    expect(upgrade()).toEqual({ status: 0, out: "" });
    const file = put("ceo-plans/acme/pricing.md", NOTE);
    const r = upgrade();
    expect(r.status).toBe(0);
    expect(r.out).toContain(file);
    expect(existsSync(file)).toBe(true);
  }, 60_000);
});

describe.skipIf(process.platform === "win32")("where a note may go", () => {
  const refuse = (id: string, writesFile = true) => refuseNoteSource(id, { env, writesFile });

  test("the default source and a folder of notes, not a code project", () => {
    expect(refuse("default")).toBeNull();
    expect(refuse("not-registered")).toBeNull();
    expect(refuse(CODE)).toContain("is a code project");
    expect(refuse(CODE, false)).toContain("is a code project");
    expect(refuse("-x; rm")).toContain("not the name of a gbrain source");
    env.GBRAIN_SOURCE = CODE;
    expect(refuse(CODE)).toContain("unset GBRAIN_SOURCE");
  });

  test("not the default source while its files go to a code project", () => {
    setBrain({ repo_path: project });
    expect(refuse("default")).toContain("gbrain config unset sync.repo_path");
    expect(refuse("default", false)).toBeNull();
    setBrain({ repo_path: project, sources: { default: { federated: true } } });
    expect(refuse("default", false)).toContain("gbrain config unset sync.repo_path");
    setBrain({ sources: { default: { federated: true, local_path: project } } });
    expect(refuse("default")).toContain(`is the code project ${project}`);
    expect(refuse("default")).toContain("set-path default");
    setBrain({ sources: { default: { federated: true }, work: { federated: true, local_path: project, strategy: "code" } } });
    expect(refuse("work")).toContain(`is the code project ${project}`);
  });

  test("while gbrain can't list its sources, only a place the last sync found to be fine", () => {
    const last = (notes_check: object) => writeFileSync(join(home, ".gstack", ".gbrain-sync-state.json"), JSON.stringify({ notes_check }));
    env.FAKE_LIST_FAILS = "1";
    expect(refuse("default")).toContain("run /sync-gbrain once");
    expect(refuse("default", false)).toContain("did not say");
    last({ places: ["default", "vault"], settings: [] });
    expect([refuse("default"), refuse("vault")]).toEqual([null, null]);
    expect(refuse("other")).toContain("run /sync-gbrain once");
    last({ places: [], settings: ["default goes to the project"] });
    expect(refuse("default")).toContain("default goes to the project");
  });

  test("a new brain whose gbrain keeps notes in a folder of its own can be used before the first sync", () => {
    env.FAKE_LIST_FAILS = "1";
    mkdirSync(join(home, ".gbrain", "content", "brain-1", "default"), { recursive: true });
    expect(refuse("default")).toBeNull();
    expect(refuse("vault")).toContain("run /sync-gbrain once");
    writeFileSync(join(home, ".gstack", ".gbrain-sync-state.json"), JSON.stringify({ notes_check: { settings: ["default goes to the project"] } }));
    expect(refuse("default")).toContain("default goes to the project");
  });

  test("a brain on another machine takes notes, but not into a code source", () => {
    writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify({ remote_mcp: { url: "https://brain.example" } }));
    env.FAKE_LIST_FAILS = "1";
    expect(refuse("default")).toBeNull();
    expect(refuse(CODE)).toContain("is a code project");
  });

  test("names the file gbrain wrote into a project after all, not an older one", () => {
    writeFileSync(join(home, ".gstack", ".gbrain-sync-state.json"), JSON.stringify({ code_sources: { [CODE]: { path: project } } }));
    const file = put("retros/week-12.md", PUT);
    expect(savedInProject("retros/week-12", "default", Date.now() - 500, env)).toBe(file);
    const nested = put(".sources/vault/retros/week-13.md", PUT);
    expect(savedInProject("retros/week-13", "vault", Date.now() - 500, env)).toBe(nested);
    utimesSync(file, new Date(0), new Date(0));
    expect(savedInProject("retros/week-12", "default", Date.now(), env)).toBeNull();
  });
});
