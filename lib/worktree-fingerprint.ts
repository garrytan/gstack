/**
 * A fingerprint of everything in a git checkout that a review could have read.
 *
 * gstack-review-log records it when a review finishes, and the Stop hook
 * computes it again before the session ends. Equal fingerprints mean nothing
 * reviewable changed in between; a different one means something did, however
 * the change was made. Both sides run this one function.
 *
 * What it covers:
 *   - HEAD: the commit it names and the branch it points at.
 *   - The raw bytes, kind (file, symlink, folder, missing) and executable bit
 *     of every path that is in HEAD, in the index, or untracked and not
 *     ignored. Files are read from disk and hashed here, so git's stat cache,
 *     clean filters, line-ending settings and index flags cannot hide an edit.
 *   - A nested repository or submodule: its own fingerprint, three levels deep.
 *   - Staged content that matches neither HEAD nor the file on disk, because
 *     the next commit would carry it.
 *   - A merge, cherry-pick, revert or rebase left in progress.
 *   - The local ignore files, so a new file cannot be hidden by ignoring it.
 *
 * What it leaves out on purpose: files git ignores, and staging that only
 * mirrors what is on disk (git add, git add -N, git reset on a path).
 * Deterministic untracked cache artifacts (root .bun/, __pycache__/, *.pyc,
 * *.pyo, .pytest_cache/, .mypy_cache/, .ruff_cache/, .DS_Store, Thumbs.db;
 * lib/wtree-cache.ts) are left out as gstack-wtree does.
 *
 * It never writes to the repository. Every GIT_* variable is dropped before
 * git runs, and the caller can name the global ignore file (the Stop hook
 * names the one the finish used), so the same checkout gives the same answer
 * in any shell. It gives
 * up, rather than guess, on a path that is not UTF-8, on more than
 * FINGERPRINT_LIMITS allows, and when its deadline passes.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from './spawn-sync';
import { isWtreeCachePath } from './wtree-cache';

export const FINGERPRINT_LIMITS = { paths: 50_000, bytes: 512 * 1024 * 1024, depth: 3, deadlineMs: 2500 };

export type WorktreeFingerprint = { ok: true; repo_root: string; sha256: string; ignore_file: string; ms: number } | { ok: false; why: string };
export interface FingerprintOptions {
  /** Stop and report failure after this long. Defaults to FINGERPRINT_LIMITS.deadlineMs. */
  deadlineMs?: number;
  /** Folders the caller itself writes to. An untracked path under one makes the fingerprint unusable, so it fails. */
  transientDirs?: string[];
  /** The global ignore file to read, in place of the one this environment and the checkout's config name. */
  ignoreFile?: string;
  env?: NodeJS.ProcessEnv;
}

class Unusable extends Error {}
type State = unknown[];
type Listing = Map<string, fs.Dirent> | string | null;
interface Budget { paths: number; bytes: number; deadline: number; env: NodeJS.ProcessEnv; ignoreFile?: string }

const EMPTY_TREE = { sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321' };
const READ_CHUNK = Buffer.allocUnsafe(1024 * 1024);
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const errCode = (e: unknown) => String((e as NodeJS.ErrnoException)?.code ?? 'EIO');
const under = (dir: string, file: string) => file === dir || file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) if (!key.toUpperCase().startsWith('GIT_')) out[key] = value;
  return { ...out, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
}

/** One checkout's reader: git queries, directory listings, and the on-disk state of a path. */
class Checkout {
  private listings = new Map<string, Listing>();
  constructor(readonly root: string, readonly budget: Budget, private depth: number) {}

  /** stdout of a git command that must succeed; allow lists exit codes that mean "no" rather than failure. */
  git(args: string[], allow: number[] = []): Buffer | null {
    const left = this.budget.deadline - Date.now();
    if (left <= 0) throw new Unusable('timed out');
    const ignore = this.budget.ignoreFile === undefined ? [] : ['-c', 'core.excludesFile=' + this.budget.ignoreFile];
    const r = spawnSync('git', ['--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...ignore, ...args], {
      cwd: this.root, env: this.budget.env, timeout: left, maxBuffer: 256 * 1024 * 1024, windowsHide: true,
    });
    if (r.status === 0 && !r.error) return r.stdout as Buffer;
    if (r.status !== null && !r.error && allow.includes(r.status)) return null;
    throw new Unusable('git ' + args[0] + ' failed' + (r.error ? ' (' + errCode(r.error) + ')' : ''));
  }

  line(args: string[], allow: number[] = []): string | null {
    const out = this.git(args, allow);
    return out === null ? null : out.toString('utf8').replace(/\r?\n$/, '');
  }

  /** NUL-separated paths as text; a path that is not valid UTF-8 cannot be named faithfully, so the fingerprint fails. */
  paths(args: string[]): string[] {
    const out = this.git(args)!;
    const list: string[] = [];
    for (let at = 0; at < out.length;) {
      const end = out.indexOf(0, at);
      const raw = out.subarray(at, end < 0 ? out.length : end);
      at = end < 0 ? out.length : end + 1;
      if (!raw.length) continue;
      const text = raw.toString('utf8');
      if (!Buffer.from(text, 'utf8').equals(raw)) throw new Unusable('a path is not UTF-8');
      list.push(text);
    }
    return list;
  }

  /** The entries of a folder, exactly as spelled on disk: null when it is not a real folder, an error code when unreadable. */
  private listing(dir: string): Listing {
    const known = this.listings.get(dir);
    if (known !== undefined) return known;
    let value: Listing = null;
    const parent = dir === '' ? null : this.listing(path.posix.dirname(dir) === '.' ? '' : path.posix.dirname(dir));
    if (dir === '' || (parent instanceof Map && parent.get(path.posix.basename(dir))?.isDirectory())) {
      try { value = new Map(fs.readdirSync(path.join(this.root, dir), { withFileTypes: true }).map(d => [d.name, d] as const)); }
      catch (e) { value = errCode(e); }
    } else if (typeof parent === 'string') value = parent;
    this.listings.set(dir, value);
    return value;
  }

  entry(rel: string): fs.Dirent | string | null {
    const dir = path.posix.dirname(rel);
    const list = this.listing(dir === '.' ? '' : dir);
    return list instanceof Map ? list.get(path.posix.basename(rel)) ?? null : list;
  }

  /** What is on disk at a path, without following a symlink at it or above it. */
  state(rel: string): State {
    if (++this.budget.paths > FINGERPRINT_LIMITS.paths) throw new Unusable('more than ' + FINGERPRINT_LIMITS.paths + ' paths');
    if (Date.now() > this.budget.deadline) throw new Unusable('timed out');
    const entry = this.entry(rel);
    if (entry === null) return ['-'];
    if (typeof entry === 'string') return ['e', entry];
    const file = path.join(this.root, rel);
    try {
      if (entry.isSymbolicLink()) return ['l', fs.readlinkSync(file, { encoding: 'buffer' }).toString('latin1')];
      if (entry.isFile()) return this.fileState(file);
      if (entry.isDirectory()) return this.folderState(rel);
    } catch (e) {
      if (e instanceof Unusable) throw e;
      return ['e', errCode(e)];
    }
    return ['o'];
  }

  private fileState(file: string): State {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return ['o'];
      this.budget.bytes += stat.size;
      if (this.budget.bytes > FINGERPRINT_LIMITS.bytes) throw new Unusable('more than ' + FINGERPRINT_LIMITS.bytes + ' bytes');
      const hash = createHash('sha256');
      const chunk = READ_CHUNK;
      let size = 0;
      for (let n = fs.readSync(fd, chunk, 0, chunk.length, null); n > 0; n = fs.readSync(fd, chunk, 0, chunk.length, null)) {
        hash.update(chunk.subarray(0, n));
        size += n;
      }
      return ['f', process.platform !== 'win32' && (stat.mode & 0o111) !== 0, size, hash.digest('hex')];
    } finally { fs.closeSync(fd); }
  }

  /** A folder git names as one path: a nested repository's own fingerprint, or every entry of a plain folder. */
  private folderState(rel: string): State {
    const inside = this.listing(rel);
    if (!(inside instanceof Map)) return ['e', inside ?? 'ENOTDIR'];
    if (inside.has('.git')) {
      if (this.depth >= FINGERPRINT_LIMITS.depth) throw new Unusable('repositories nested more than ' + FINGERPRINT_LIMITS.depth + ' deep');
      const nested = fingerprintCheckout(fs.realpathSync(path.join(this.root, rel)), this.budget, this.depth + 1, []);
      return ['r', nested.head, nested.sha256];
    }
    return ['d', [...inside.keys()].sort().map(name => [name, this.state(rel + '/' + name)])];
  }

  /** The object id git would give the file or symlink at a path, or null when there is neither. */
  blobId(rel: string, format: string): string | null {
    const entry = this.entry(rel);
    if (!entry || typeof entry === 'string' || !(entry.isFile() || entry.isSymbolicLink())) return null;
    try {
      const file = path.join(this.root, rel);
      const bytes = entry.isSymbolicLink() ? fs.readlinkSync(file, { encoding: 'buffer' }) : fs.readFileSync(file);
      return createHash(format === 'sha256' ? 'sha256' : 'sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    } catch { return null; }
  }
}

/** Staged entries that differ from HEAD and are not simply what is on disk. */
function stagedElsewhere(repo: Checkout, base: string, format: string, states: Map<string, State>): State[] {
  const raw = repo.paths(['diff', '--cached', '--raw', '-z', '--no-renames', '--no-abbrev', '--ita-invisible-in-index', base, '--']);
  const out: State[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [, mode, , id, status] = raw[i]!.replace(/^:/, '').split(' ');
    const rel = raw[i + 1]!;
    const disk = states.get(rel) ?? repo.state(rel);
    const mirrorsDisk = mode === '000000' ? disk[0] === '-'
      : mode === '160000' ? disk[0] === 'r' && disk[1] === id
      : mode === '120000' ? disk[0] === 'l' && repo.blobId(rel, format) === id
      : disk[0] === 'f' && repo.blobId(rel, format) === id;
    if (!mirrorsDisk) out.push([rel, mode, id, status]);
  }
  return out;
}

const GIT_PATHS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'info/exclude'];

/** The global ignore file git would read here: the configured one, else the default under the environment's config folder. */
function globalIgnoreFile(repo: Checkout): string {
  const configured = repo.line(['config', '--type=path', '--get', 'core.excludesFile'], [1]);
  const home = repo.budget.env.XDG_CONFIG_HOME || path.join(repo.budget.env.HOME ?? '', '.config');
  return path.resolve(repo.root, configured || path.join(home, 'git', 'ignore'));
}

/** Git's in-progress markers and the ignore files, each as its content hash or null. The global ignore file counts by content, not by where it is. */
function surroundings(repo: Checkout, gitPaths: string[]): State[] {
  const read = (file: string): string | null => {
    try { return fs.statSync(file).isDirectory() ? 'folder' : sha256(fs.readFileSync(file)); } catch { return null; }
  };
  return [...GIT_PATHS.map((name, i) => [name, read(path.resolve(repo.root, gitPaths[i]!))]), ['core.excludesFile', read(repo.budget.ignoreFile!)]];
}

/** One git call for the checkout's top folder, object format, marker paths, HEAD commit and HEAD ref; a second when HEAD has no commit yet. */
function describeCheckout(repo: Checkout): { top: string; format: string; gitPaths: string[]; head: string; ref: string } {
  const where = ['rev-parse', '--show-toplevel', '--show-object-format', ...GIT_PATHS.flatMap(name => ['--git-path', name])];
  const born = repo.line([...where, 'HEAD^{commit}', '--symbolic-full-name', 'HEAD'], [128]);
  const lines = (born ?? repo.line(where) ?? '').split(/\r?\n/);
  if (lines.length !== 2 + GIT_PATHS.length + (born === null ? 0 : 2)) throw new Unusable('git rev-parse gave an unexpected answer');
  const [top, format, ...rest] = lines as [string, string, ...string[]];
  const gitPaths = rest.slice(0, GIT_PATHS.length);
  if (born !== null) return { top, format, gitPaths, head: rest[GIT_PATHS.length]!, ref: rest[GIT_PATHS.length + 1]! };
  return { top, format, gitPaths, head: 'unborn', ref: repo.line(['symbolic-ref', '-q', 'HEAD'], [1]) || 'detached' };
}

function fingerprintCheckout(root: string, budget: Budget, depth: number, transientDirs: string[]): { head: string; sha256: string } {
  const repo = new Checkout(root, budget, depth);
  const { top, format, gitPaths, head, ref } = describeCheckout(repo);
  let resolvedTop = '';
  try { resolvedTop = fs.realpathSync(top); } catch { /* compared below */ }
  if (resolvedTop !== root) throw new Unusable('not the top of a git checkout');
  const listed = repo.paths(['ls-files', '-t', '--cached', '--others', '--exclude-standard', '-z']);
  const untracked = listed.filter(p => p.startsWith('? ')).map(p => p.slice(2).replace(/\/$/, '')).filter(p => !isWtreeCachePath(p));
  if (untracked.some(p => transientDirs.some(dir => under(dir, path.join(root, p)) || under(path.join(root, p), dir)))) {
    throw new Unusable('gstack keeps its own files inside this checkout');
  }
  const tracked = [...(head === 'unborn' ? [] : repo.paths(['ls-tree', '-r', '-z', '--name-only', '--full-tree', 'HEAD'])),
    ...listed.filter(p => !p.startsWith('? ')).map(p => p.slice(2))];
  const states = new Map<string, State>();
  for (const rel of [...new Set([...tracked, ...untracked])].sort()) states.set(rel, repo.state(rel));
  const base = head === 'unborn' ? EMPTY_TREE[format === 'sha256' ? 'sha256' : 'sha1'] : 'HEAD';
  const staged = stagedElsewhere(repo, base, format, states);
  return { head, sha256: sha256(JSON.stringify(['gstack-worktree', 1, head, ref, surroundings(repo, gitPaths), [...states], staged])) };
}

/** The fingerprint of the checkout whose top folder is repoRoot, or why there is none. */
export function worktreeFingerprint(repoRoot: string, opts: FingerprintOptions = {}): WorktreeFingerprint {
  const started = Date.now();
  try {
    const root = fs.realpathSync(repoRoot);
    const transient = (opts.transientDirs ?? []).flatMap(dir => { try { return [fs.realpathSync(dir)]; } catch { return []; } });
    const budget: Budget = { paths: 0, bytes: 0, deadline: started + (opts.deadlineMs ?? FINGERPRINT_LIMITS.deadlineMs), env: gitEnv(opts.env ?? process.env) };
    const ignoreFile = opts.ignoreFile ?? globalIgnoreFile(new Checkout(root, budget, 0));
    budget.ignoreFile = ignoreFile;
    const { sha256: digest } = fingerprintCheckout(root, budget, 0, transient);
    return { ok: true, repo_root: root, sha256: digest, ignore_file: ignoreFile, ms: Date.now() - started };
  } catch (e) {
    return { ok: false, why: e instanceof Unusable ? e.message : 'cannot read the checkout (' + errCode(e) + ')' };
  }
}
