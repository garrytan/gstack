/**
 * What one test run touched in this checkout, read from `strace -f -y` lines.
 *
 * Every path a system call names counts as touched, whether the call found
 * something or not: a missing file decides a test as much as a present one.
 * Folder listings are kept apart, because only a new or deleted entry changes
 * them. Git is read by what it opens: its index lists the files, except those
 * every `git ls-files` of the test left out by name, and its objects hold the
 * history.
 *
 * Bun lists every parent folder of an imported module once per process, with
 * the same calls as a test's own readdir. One listing of such a folder is
 * taken as Bun's; a second one, or a listing of any other folder, is the test's.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export const TRACED_CALLS = ['open', 'openat', 'openat2', 'execve', 'execveat', 'stat', 'lstat', 'newfstatat', 'statx', 'access', 'faccessat', 'faccessat2',
  'readlink', 'readlinkat', 'chdir', 'fchdir', 'getdents64', 'link', 'linkat', 'symlink', 'symlinkat', 'rename', 'renameat', 'renameat2', 'clone', 'clone3', 'fork', 'vfork'];
export const straceArgs = (sink: string) => ['-f', '-y', '--seccomp-bpf', '--kill-on-exit', '-q', '-s', '4096', '-e', `trace=${TRACED_CALLS.join(',')}`, '-e', 'signal=none', '-o', `|${sink}`];

/** `except` names the files and folders a test that read git's index left out of its listing. */
export interface Touched { touch: string[]; list: string[]; git?: 'index' | 'history'; except?: string[] }

interface Image { program: string; args: string[]; cwd: string; opened: Set<string>; looked: Set<string>; listed: Map<string, number>; index: boolean; objects: boolean }
interface Task { image: Image | null; cwd: string | null; waiting: Array<(task: Task) => void>; pending: string }

const LINE = /^(\d+)\s+(.*)$/s;
const RESUMED = /^<\.\.\. \w+ resumed>(.*)$/s;
const CALL = /^(\w+)\((.*)$/s;
const AT = /^(?:AT_FDCWD|-?\d+)(?:<((?:[^<>\\]|\\.)*)>)?(?:\(deleted\))?, "((?:[^"\\]|\\.)*)"/s;
const FIRST = /^"((?:[^"\\]|\\.)*)"/s;
const DESCRIPTOR = /^\d+<((?:[^<>\\]|\\.)*)>/;
const STRINGS = /"((?:[^"\\]|\\.)*)"/g;
/** bunfig.toml loads it before every test file. */
const PRELOADED = 'test-setup.ts';
/** A name `git ls-files` leaves out, without wildcards. */
const LEFT_OUT = /^:(?:!|\^|\(exclude\))([^*?[\]:()!^]+)$/;
const CODE = /\.[cm]?[jt]sx?$/;
/** These open git's index too, but answer from its names, or from .gitignore for the paths they are given. */
const NAMES_ONLY = new Set(['check-ignore', 'config', 'for-each-ref', 'rev-parse', 'tag']);

/** The git command of a command line, what follows it, and the folder it runs in. */
function gitCommand({ args, cwd }: Image): { command: string; rest: string[]; folder: string } {
  let at = 1;
  let folder = cwd;
  for (; at < args.length && args[at]!.startsWith('-'); at += 1) {
    if (args[at] === '-C') folder = path.resolve(folder, args[at + 1] ?? '');
    if (args[at] === '-C' || args[at] === '-c') at += 1;
  }
  return { command: args[at] ?? '', rest: args.slice(at + 1), folder };
}

const unquote = (text: string) => (text.includes('\\')
  ? Buffer.from(text.replace(/\\(x[0-9a-f]{2}|[0-7]{1,3}|.)/gs, (_, e: string) => (e[0] === 'x' ? String.fromCharCode(parseInt(e.slice(1), 16))
    : /^[0-7]/.test(e) ? String.fromCharCode(parseInt(e, 8)) : ({ n: '\n', t: '\t', r: '\r' } as Record<string, string>)[e] ?? e)), 'latin1').toString('utf8')
  : text);

const importsOf = new Map<string, string[]>();
function importedBy(file: string): string[] {
  const known = importsOf.get(file);
  if (known) return known;
  let found: string[] = [];
  try {
    found = new Bun.Transpiler({ loader: /x$/.test(file) ? 'tsx' : 'ts' }).scanImports(fs.readFileSync(file, 'utf8').replace(/^#!/, '//')).map(entry => entry.path).filter(name => /^\.{1,2}(\/|$)|^\//.test(name));
  } catch { /* an unreadable module explains no listing */ }
  importsOf.set(file, found);
  return found;
}

export class StraceReads {
  private readonly tasks = new Map<string, Task>();
  private readonly images: Image[] = [];
  private readonly links = new Map<string, string>();
  private readonly prefix: string;
  private readonly running = new Set<string>();
  private first: string | null = null;

  constructor(private readonly root: string) { this.prefix = `${root}/`; }

  line(raw: string): void {
    const match = LINE.exec(raw);
    if (!match) return;
    let text = match[2]!;
    this.first ??= match[1]!;
    if (text.startsWith('+++ ')) { this.running.delete(match[1]!); return; }
    this.running.add(match[1]!);
    const task = this.task(match[1]!);
    const resumed = RESUMED.exec(text);
    if (resumed) { text = task.pending + resumed[1]!; task.pending = ''; }
    else if (text.endsWith(' <unfinished ...>')) { task.pending = text.slice(0, -' <unfinished ...>'.length); this.call(task, task.pending, true); return; }
    this.call(task, text, false);
  }

  /** The processes a run left behind once its own command ended; strace waits for every one of them. */
  leftBehind(): number[] { return this.first === null || this.running.has(this.first) ? [] : [...this.running].map(Number); }

  finish(): Touched {
    for (const task of this.tasks.values()) if (task.waiting.length) this.begin(task, null, this.root);
    const touch = new Set<string>();
    const list = new Set<string>();
    let index = false;
    let history = false;
    let except: string[] | null = null;
    for (const image of this.images) {
      const git = /^git(\.|-|$)/.test(image.program);
      for (const file of image.opened) touch.add(file);
      const { command, rest, folder } = git ? gitCommand(image) : { command: '', rest: [], folder: '' };
      // `show <full commit>:<file>` gives the same bytes in every checkout.
      if (command === 'show' && rest.length === 1 && /^[0-9a-f]{40}:./.test(rest[0]!)) continue;
      history ||= image.objects;
      if (NAMES_ONLY.has(command) && !rest.some(arg => arg.startsWith(':') || arg === '--stdin')) {
        if (command === 'check-ignore') for (const file of image.looked) touch.add(file);
        continue;
      }
      index ||= image.index;
      // Git compares what it lists and looks at with its index, and both are the same in every clean checkout.
      const indexed = image.index || (git && image.listed.size > 0);
      if (indexed) {
        const named = command === 'ls-files' && folder === this.root ? rest.flatMap(arg => LEFT_OUT.exec(arg)?.[1]?.replace(/\/$/, '') ?? []) : [];
        except = except ? except.filter(file => named.includes(file)) : named;
      }
      if (git) { index ||= indexed; continue; }
      for (const file of image.looked) touch.add(file);
      const own = image.program === 'bun' ? this.importFolders(image) : new Set<string>();
      for (const [folder, times] of image.listed) if (times > 1 || !own.has(folder)) list.add(folder);
    }
    return { touch: [...touch].sort(), list: [...list].sort(), ...(history ? { git: 'history' as const } : index ? { git: 'index' as const, ...(except?.length ? { except } : {}) } : {}) };
  }

  private task(pid: string): Task {
    let task = this.tasks.get(pid);
    if (!task) {
      task = { image: null, cwd: null, waiting: [], pending: '' };
      this.tasks.set(pid, task);
      if (this.tasks.size === 1) this.begin(task, null, this.root);
    }
    return task;
  }

  private newImage(program: string, args: string[], cwd: string): Image {
    const image: Image = { program, args, cwd, opened: new Set(), looked: new Set(), listed: new Map(), index: false, objects: false };
    this.images.push(image);
    return image;
  }

  /** A child's first lines can come before the line that names its parent; they wait for its program and folder. */
  private begin(task: Task, parent: Task | null, cwd: string): void {
    if (task.image) return;
    task.image = parent?.image ?? this.newImage('', [], cwd);
    task.cwd ??= cwd;
    for (const next of task.waiting.splice(0)) next(task);
  }

  private call(task: Task, text: string, unfinished: boolean): void {
    if (!task.image) {
      const held = /^execve(at)?\(/.test(text) && unfinished;
      if (!held) task.waiting.push(ready => this.call(ready, text, unfinished));
      return;
    }
    const match = CALL.exec(text);
    if (!match) return;
    const [, name, rest] = match as unknown as [string, string, string];
    if (/^(clone3?|v?fork)$/.test(name)) {
      const child = / = (\d+)(?:<[^>]*>)?\s*$/.exec(rest)?.[1];
      if (child) this.begin(this.task(child), task, task.cwd!);
      return;
    }
    // The paths of a call stand in its first half; the second half adds only the result.
    const ok = / = 0\s*$/.test(rest);
    if (name === 'getdents64') {
      const folder = DESCRIPTOR.exec(rest)?.[1];
      const file = folder !== undefined && ok ? this.inside(unquote(folder)) : null;
      if (file !== null) task.image.listed.set(file, (task.image.listed.get(file) ?? 0) + 1);
      return;
    }
    if (name === 'fchdir') {
      const folder = DESCRIPTOR.exec(rest)?.[1];
      if (folder !== undefined && ok) task.cwd = unquote(folder);
      return;
    }
    const at = AT.exec(rest);
    const first = at ? null : FIRST.exec(rest);
    if (!at && !first) return;
    if (at?.[1] !== undefined && rest.startsWith('AT_FDCWD')) task.cwd = unquote(at[1]);
    const base = at?.[1] !== undefined ? unquote(at[1]) : task.cwd!;
    const named = path.resolve(base, unquote((at ? at[2] : first![1])!));
    if (name === 'chdir') { if (ok) task.cwd = named; this.touch(task.image, named, false); return; }
    if (name === 'execve' || name === 'execveat') {
      if (unfinished) return;
      if (ok) task.image = this.newImage(path.basename(named), [...(/\[(.*?)\](?:, |$)/s.exec(rest)?.[1] ?? '').matchAll(STRINGS)].map(entry => unquote(entry[1]!)), task.cwd!);
      this.touch(task.image, named, true);
      return;
    }
    if (/^(sym)?link|^rename/.test(name)) {
      const strings = [...rest.matchAll(STRINGS)].map(entry => unquote(entry[1]!));
      const second = /, (?:AT_FDCWD|\d+)<((?:[^<>\\]|\\.)*)>, "/.exec(rest)?.[1];
      const target = strings[1] === undefined ? null : path.resolve(name.startsWith('symlink') ? (second === undefined ? task.cwd! : unquote(second)) : second === undefined ? base : unquote(second), strings[1]);
      if (name.startsWith('symlink')) { if (target && ok) this.links.set(target, path.resolve(path.dirname(target), strings[0]!)); }
      else this.touch(task.image, named, true);
      if (target) this.touch(task.image, target, false);
      return;
    }
    const opens = name.startsWith('open');
    this.touch(task.image, named, opens);
    const real = opens ? / = \d+<((?:[^<>\\]|\\.)*)>/.exec(rest)?.[1] : undefined;
    if (real !== undefined) this.touch(task.image, unquote(real), true);
  }

  /** The path in this checkout, through links the run made itself; null outside of it. */
  private inside(file: string): string | null {
    if (!file.startsWith('/')) return null;
    for (let hops = 0; hops < 8 && file !== this.root && !file.startsWith(this.prefix); hops += 1) {
      let at = file;
      while (at !== '/' && !this.links.has(at)) at = path.dirname(at);
      if (at === '/') return null;
      file = path.normalize(this.links.get(at)! + file.slice(at.length));
    }
    return file === this.root ? '' : file.startsWith(this.prefix) ? file.slice(this.prefix.length) : null;
  }

  private touch(image: Image, file: string, opened: boolean): void {
    const inside = this.inside(file);
    if (inside === null || inside === '' || /(^|\/)node_modules(\/|$)/.test(inside)) return;
    if (inside === '.git' || inside.startsWith('.git/')) {
      if (!opened) return;
      image.index ||= inside === '.git/index';
      image.objects ||= inside.endsWith('.pack') || /^\.git\/objects\/[0-9a-f]{2}\//.test(inside);
      return;
    }
    (opened ? image.opened : image.looked).add(inside);
  }

  /** The parent folders of every module this Bun process loaded from this checkout, from the files its command names. */
  private importFolders(image: Image): Set<string> {
    const files = new Set(image.opened);
    const queue = [PRELOADED, ...image.args].map(arg => this.inside(path.resolve(image.cwd, arg))).filter((file): file is string => file !== null && files.has(file));
    const loaded = new Set(queue);
    const folders = new Set<string>();
    while (queue.length) {
      const file = queue.pop()!;
      for (let folder = path.dirname(file); ; folder = path.dirname(folder)) {
        folders.add(folder === '.' ? '' : folder);
        if (folder === '.') break;
      }
      if (!CODE.test(file)) continue;
      for (const name of importedBy(path.join(this.root, file))) {
        const target = this.inside(path.resolve(this.root, path.dirname(file), name));
        if (target === null) continue;
        const stem = target.replace(/\.[cm]?jsx?$/, '');
        const found = [target, ...[target, stem, `${target}/index`].flatMap(base => ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json'].map(ending => base + ending))].find(entry => files.has(entry));
        if (found && !loaded.has(found)) { loaded.add(found); queue.push(found); }
      }
    }
    return folders;
  }
}
