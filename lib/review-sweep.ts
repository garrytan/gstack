/**
 * review-sweep — the per-stage sweep that enforces the fetch rule (GST-1322 PR B, docs/review-policy.md#what-readers-may-fetch).
 *
 * Capy exposes no reader's jam id, so a pass cannot read a reader's own tool calls. Instead the pass program takes an
 * inventory of git repositories and big files under fixed roots before a stage's readers start, and again after the last
 * of them is collected. A repository that is new and has a network remote, or a new file of BIG_BYTES or more, is a fetch
 * that stage made. Attribution is per stage: every reader of the stage is quarantined (its reply moved under
 * <out>/quarantine/, its findings taken out of merged.jsonl), verify refuses, and the stage reruns once, each slot as
 * `<reader>#2`. A second violation stops the pass. A sweep that hit its bounds is `partial`: a note, never a refusal.
 *
 * Nothing here deletes anything, and nothing prints a delete command: no transcript can attribute a path to a reader today,
 * so every found path is reported as KEEP for the lane to inspect and leave alone.
 *
 * Three kinds of new directory are not fetches and print FETCH_IGNORED instead: a test fixture root below a sweep
 * root that carries FIXTURE_MARKER (test-setup.ts puts every test's temp paths under one), a repository whose every
 * network remote resolves to a local path through url.<base>.insteadOf (the ship fixtures' fake GitHub origin), and a
 * repository whose remotes are strictly parsed loopback URLs (http/https/git on 127.0.0.1, localhost or [::1], such as
 * local test servers). A new big file that is a byte-identical copy of the runtime running the sweep is not one either
 * (FETCH_IGNORED host-runtime, GST-3959).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FIXTURE_MARKER } from './fixture-marker';
import { networkTarget } from './review-fetch';
import { appendEvent, readLedger, readerKey } from './review-ledger';
import type { Manifest, PassReader, Stage } from './review-pass';

export const SWEEP_DEPTH = 6;
export const SWEEP_MAX_ENTRIES = 200_000;
export const SWEEP_BUDGET_MS = 20_000;
export const BIG_BYTES = 100 * 1024 * 1024;
const SKIP = new Set(['node_modules', '.git']);
const SCP = /^(?:[\w.-]+@)?[\w.-]+:(?!\/\/)[\w./-]+$/;
const LOOPBACK_SCHEME = /^(?:https?|git):\/\//i;
const LOOPBACK_RAW_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export interface Inventory { at: number; roots: string[]; repos: Record<string, string[]>; big: Record<string, number>; ignored?: Record<string, Omit<Ignored, 'path'>>; partial?: string }
export interface Found { path: string; kind: 'repo' | 'download'; remote?: string; bytes: number | null }
/** A new directory the sweep saw and did not count: a marked test fixture root, a repository whose remote resolves locally or targets loopback, or an exempt build/runtime file. */
export interface Ignored { path: string; reason: 'fixture-marker' | 'local-remote' | 'loopback-remote' | 'build-output' | 'host-runtime'; remote?: string }
export type SweepVerdict = 'clean' | 'violation' | 'partial';
export interface StageSweep {
  attempt: number;
  start?: { at: string; file: string; partial?: string };
  end?: { at: string; verdict: SweepVerdict; found: Found[]; ignored?: Ignored[]; partial?: string };
  /** Earlier attempts of this stage, newest last. */
  history?: Array<Omit<StageSweep, 'history'>>;
}

/** The workspace (the checkout's parent), home and the temp dir, or GSTACK_SWEEP_ROOTS (path-delimited; tests); drives are never walked. */
export const defaultRoots = (checkout: string) => process.env.GSTACK_SWEEP_ROOTS?.split(path.delimiter).filter(Boolean) ?? [path.dirname(checkout), os.homedir(), os.tmpdir()];
export const defaultSkip = () => [path.join(os.homedir(), '.capy', 'drive')];
/** Capy's drive sync engine database under ~/.capy/drive-engine grows on its own (GST-3359); the folder is still walked and nothing else in it is exempt. */
const ENGINE_DB = /^state\.db(?:-wal|-shm|-journal)?$/;

/**
 * A remote URL with nothing that can carry a credential: userinfo removed and a query read as `?<redacted>`
 * (`https://user:PASSWORD@host/r.git#x` reads `https://host/r.git#x`). git's `[user@]host:path` form has no password and stays
 * as it is. Anything else, a value the URL parser rejects included, reads `<redacted>`: it is never recorded or printed raw.
 */
export function redactUrl(v: string): string {
  if (SCP.test(v)) return v;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return '<redacted>';
  try {
    const u = new URL(v);
    if (!u.username && !u.password && !u.search) return v;
    return `${u.protocol}//${u.host}${u.pathname}${u.search ? '?<redacted>' : ''}${u.hash}`;
  } catch { return '<redacted>'; }
}

/**
 * True only for an explicit `http://`, `https://` or `git://` URL whose parsed host is strictly
 * `127.0.0.1`, `localhost` or `[::1]`/`::1`. Rejects whitespace, control characters, backslashes,
 * ambiguous multi-`@` or percent-encoded userinfo, userinfo on `git://`, invalid ports, SCP/SSH
 * remotes and transport helpers fail-closed.
 */
export function isLoopbackUrl(v: string): boolean {
  if (!LOOPBACK_SCHEME.test(v) || /[\s\\\x00-\x1f\x7f]/.test(v)) return false;
  const afterScheme = v.slice(v.indexOf('://') + 3);
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? '';
  const at = authority.indexOf('@');
  if (at !== -1) {
    if (/^git:/i.test(v) || authority.indexOf('@', at + 1) !== -1 || authority.slice(0, at).includes('%')) return false;
  }
  const hostPort = at === -1 ? authority : authority.slice(at + 1);
  if (!LOOPBACK_RAW_HOST.test(hostPort)) return false;
  try {
    const u = new URL(v);
    if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'git:') return false;
    if (u.port && (+u.port < 1 || +u.port > 65535)) return false;
    return LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Whether git would reach a non-loopback remote over the network: any `scheme://` except `file:` and strictly parsed
 * loopback (`http://`, `https://`, `git://` on `127.0.0.1`, `localhost` or `[::1]`), a `<transport>::` helper, or
 * git's `[user@]host:path` form (a colon with no slash before it; one letter before it is a Windows drive).
 */
export function networkRemote(v: string): boolean {
  if (/^file:/i.test(v) || isLoopbackUrl(v)) return false;
  return networkTarget(v) !== null || /^[a-z][a-z0-9+.-]*:(?::|\/\/)/i.test(v) || /^(?:[^@/]+@)?(?:\[[^\]/]+\]|[^/:@[]{2,}):(?!\/\/)/.test(v);
}

interface ConfigEntry { key: string; value: string }
const NULL_DEV = process.platform === 'win32' ? 'NUL' : '/dev/null';
const parseConfigNull = (stdout: string): ConfigEntry[] =>
  stdout.split('\0').flatMap(e => { const i = e.indexOf('\n'); return i >= 0 ? [{ key: e.slice(0, i), value: e.slice(i + 1) }] : []; });
const insteadOfRules = (entries: ReadonlyArray<ConfigEntry>) =>
  entries.filter(e => /^url\..*\.insteadof$/.test(e.key) && e.value).map(e => ({ from: e.value, to: e.key.slice(4, -'.insteadof'.length) }));

/**
 * Apply the longest matching url.<base>.insteadOf rule to `value`. When multiple rules tie at the longest prefix
 * length and disagree on network classification, fail closed and pick the network destination (immune to Git's
 * destination-base grouping order).
 */
function applyInsteadOf(value: string, rules: ReadonlyArray<{ from: string; to: string }>): string {
  const hits = rules.filter(x => value.startsWith(x.from));
  if (!hits.length) return value;
  const maxLen = Math.max(...hits.map(x => x.from.length));
  const tied = hits.filter(x => x.from.length === maxLen).map(x => x.to + value.slice(x.from.length));
  return tied.find(u => networkRemote(u)) ?? tied[0]!;
}

const stripGitConfig = (): NodeJS.ProcessEnv => {
  if (!('GIT_CONFIG' in process.env)) return process.env;
  const env = { ...process.env };
  delete env.GIT_CONFIG;
  return env;
};

const localOnlyGitEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: NULL_DEV, GIT_CONFIG_NOSYSTEM: '1' };
  delete env.GIT_CONFIG;
  delete env.GIT_CONFIG_PARAMETERS;
  delete env.GIT_CONFIG_COUNT;
  return env;
};

/**
 * A repository's remotes as git itself reads its config (following `[include]` and `[includeIf]` for standalone
 * repositories without walking a linked worktree's `commondir`, stripping `GIT_CONFIG`, and evaluating effective
 * global/system/env `url.<base>.insteadOf` rules before granting any local or loopback exemption, failing closed with
 * `<config-unreadable>` if config cannot be read): `network` holds the ones git would fetch over the network,
 * `loopback` strictly parsed loopback URLs, and `local` the network- or loopback-looking ones insteadOf sends to a
 * local path. Recorded only through redactUrl.
 */
function remotes(gitDir: string): { network: string[]; local: string[]; loopback: string[] } {
  const out = { network: [] as string[], local: [] as string[], loopback: [] as string[] };
  const isWorktree = fs.existsSync(path.join(gitDir, 'commondir'));
  const cfg = path.join(gitDir, isWorktree ? 'config.worktree' : 'config');
  if (!fs.existsSync(cfg)) return out;
  const localEnv = localOnlyGitEnv();
  const pattern = '\\.url$|^url\\..*\\.insteadof$';
  let r = isWorktree
    ? spawnSync('git', ['config', '--file', cfg, '--includes', '--null', '--get-regexp', pattern], { encoding: 'utf8', env: localEnv, timeout: 5_000 })
    : spawnSync('git', ['--git-dir', gitDir, 'config', '--local', '--includes', '--null', '--get-regexp', pattern], { encoding: 'utf8', env: localEnv, timeout: 5_000 });
  if (!isWorktree && r.status !== 0 && r.status !== 1) {
    r = spawnSync('git', ['config', '--file', cfg, '--includes', '--null', '--get-regexp', pattern], { encoding: 'utf8', env: localEnv, timeout: 5_000 });
  }
  if (r.status === 1) return out;
  if (r.status !== 0) { out.network.push('<config-unreadable>'); return out; }
  if (!r.stdout) return out;
  const entries = parseConfigNull(r.stdout);
  const localRules = insteadOfRules(entries);
  let effCache: { ok: true; rules: Array<{ from: string; to: string }> } | { ok: false } | null = null;
  const effectiveRules = () => {
    if (effCache) return effCache;
    const e = spawnSync('git', ['--git-dir', gitDir, 'config', '--includes', '--null', '--get-regexp', '^url\\..*\\.insteadof$'], { encoding: 'utf8', env: stripGitConfig(), timeout: 5_000 });
    effCache = e.status === 0 ? { ok: true, rules: insteadOfRules(parseConfigNull(e.stdout ?? '')) } : e.status === 1 ? { ok: true, rules: [] } : { ok: false };
    return effCache;
  };
  for (const { key, value } of entries) {
    if (!/\.url$/.test(key)) continue;
    const url = applyInsteadOf(value, localRules);
    if (networkRemote(url)) { out.network.push(redactUrl(url)); continue; }
    const eff = effectiveRules();
    if (!eff.ok) { out.network.push('<config-unreadable>'); continue; }
    const effUrl = applyInsteadOf(value, eff.rules);
    if (networkRemote(effUrl)) out.network.push(redactUrl(effUrl));
    else if (isLoopbackUrl(effUrl)) out.loopback.push(redactUrl(effUrl));
    else if (networkRemote(value) || isLoopbackUrl(value)) out.local.push(redactUrl(value));
  }
  return out;
}

/** The git directory a directory holds: its `.git` (a directory, or a file naming one), or itself when it is a bare repository. */
function gitDirOf(dir: string, names: Set<string>): string | null {
  if (names.has('.git')) {
    const g = path.join(dir, '.git');
    try {
      if (fs.statSync(g).isDirectory()) return g;
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(g, 'utf8'));
      return m ? path.resolve(dir, m[1]!.trim()) : null;
    } catch { return null; }
  }
  return names.has('HEAD') && names.has('objects') && names.has('refs') ? dir : null;
}

/**
 * Git repositories (with their redacted network remotes) and files of BIG_BYTES or more under the roots, to SWEEP_DEPTH, without following
 * symlinks or entering node_modules, .git, a repository other than the checkout or a directory below a root that carries
 * FIXTURE_MARKER (recorded in `ignored`, like a repository whose only network-looking remotes resolve locally). Past
 * SWEEP_MAX_ENTRIES entries or SWEEP_BUDGET_MS the inventory stops and says so in `partial`.
 */
export function inventory(roots: readonly string[], checkout: string, skip: readonly string[] = defaultSkip(), now = Date.now()): Inventory {
  const inv: Inventory = { at: now, roots: roots.map(r => realOr(r)), repos: {}, big: {}, ignored: {} };
  const deadline = Date.now() + SWEEP_BUDGET_MS;
  const home = realOr(checkout);
  const engine = realOr(path.join(os.homedir(), '.capy', 'drive-engine')) + path.sep;
  const seen = new Set<string>();
  let entries = 0;
  const walk = (dir: string, depth: number) => {
    if (inv.partial || seen.has(dir) || skip.some(s => dir === s || dir.startsWith(s + path.sep))) return;
    seen.add(dir);
    let list: fs.Dirent[];
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries += list.length;
    if (entries > SWEEP_MAX_ENTRIES) { inv.partial = `more than ${SWEEP_MAX_ENTRIES} entries`; return; }
    if (Date.now() > deadline) { inv.partial = `past ${SWEEP_BUDGET_MS / 1000}s`; return; }
    if (depth > 0 && list.some(d => d.name === FIXTURE_MARKER && d.isFile())) { inv.ignored![dir] = { reason: 'fixture-marker' }; return; }
    const gitDir = gitDirOf(dir, new Set(list.map(d => d.name)));
    if (gitDir) {
      const { network, local, loopback } = remotes(gitDir);
      inv.repos[dir] = network;
      if (!network.length && local.length) inv.ignored![dir] = { reason: 'local-remote', remote: local[0] };
      else if (!network.length && loopback.length) inv.ignored![dir] = { reason: 'loopback-remote', remote: loopback[0] };
      if (dir !== home) return;
    }
    for (const d of list) {
      const p = path.join(dir, d.name);
      if (d.isFile()) {
        if (ENGINE_DB.test(d.name) && dir.startsWith(engine)) continue;
        try {
          const s = fs.statSync(p);
          if (s.size < BIG_BYTES) continue;
          if (buildOutput(home, p)) inv.ignored![p] = { reason: 'build-output' };
          else if (Date.now() <= deadline && hostRuntimeCopy(p, s.size)) inv.ignored![p] = { reason: 'host-runtime' };
          else inv.big[p] = s.size;
        } catch { /* gone */ }
        continue;
      }
      if (d.isDirectory() && !SKIP.has(d.name) && depth < SWEEP_DEPTH) walk(p, depth + 1);
    }
  };
  for (const r of inv.roots) walk(r, 0);
  return inv;
}

function realOr(p: string): string { try { return fs.realpathSync(p); } catch { return path.resolve(p); } }

/** ELF, Mach-O (32, 64 and universal, either byte order) and PE headers: what a compiler or `bun build --compile` writes. */
const NATIVE_MAGIC = [[0x7f, 0x45, 0x4c, 0x46], [0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf], [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe], [0xca, 0xfe, 0xba, 0xbe], [0x4d, 0x5a]];

/**
 * A big file the checkout's own build writes, not a fetch (GSTA-745: `bin/gstack-cso-core`, 110 MB, built while a stage ran):
 * a native executable inside the checkout at a path its committed, unmodified root `.gitignore` names exactly, with no glob.
 * Anything else, a download into an ignored directory or under a glob included, stays a fetch.
 */
function buildOutput(checkout: string, file: string): boolean {
  const rel = path.relative(checkout, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const git = (args: string[]) => spawnSync('git', ['-C', checkout, ...args], { encoding: 'utf8', timeout: 10_000 });
  if (git(['ls-files', '--error-unmatch', '--', '.gitignore']).status !== 0 || git(['diff', '--quiet', 'HEAD', '--', '.gitignore']).status !== 0) return false;
  const hit = /^\.gitignore:\d+:(.*)\t/.exec(git(['check-ignore', '--no-index', '-v', '--', rel.split(path.sep).join('/')]).stdout ?? '');
  if (!hit || hit[1]!.replace(/^\//, '') !== rel.split(path.sep).join('/')) return false;
  const head = Buffer.alloc(4);
  try { const fd = fs.openSync(file, 'r'); try { fs.readSync(fd, head, 0, 4, 0); } finally { fs.closeSync(fd); } } catch { return false; }
  return NATIVE_MAGIC.some(m => m.every((b, i) => head[i] === b));
}
function sha256File(file: string): string {
  const hash = createHash('sha256'), buf = Buffer.alloc(1 << 20), fd = fs.openSync(file, 'r');
  try { for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n)); } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

let hostRuntime: { exe: string; size: number; sha256?: string } | null | undefined;
/**
 * A copy of a binary already on the machine, not a fetch (GST-3959: gstack-evals#463's tests copy their own `bun` into /tmp):
 * a file with exactly the size and SHA-256 of the runtime running this sweep (process.execPath, hashed at most once per process
 * and only when a file of its size turns up). A name, a path, or any other binary never counts, and past the sweep's time budget
 * no file is hashed, so it stays a download.
 */
function hostRuntimeCopy(file: string, size: number): boolean {
  if (hostRuntime === undefined) {
    try { const exe = fs.realpathSync(process.execPath); hostRuntime = { exe, size: fs.statSync(exe).size }; } catch { hostRuntime = null; }
  }
  if (!hostRuntime || size !== hostRuntime.size) return false;
  try { hostRuntime.sha256 ??= sha256File(hostRuntime.exe); return sha256File(file) === hostRuntime.sha256; } catch { return false; }
}

function du(p: string): number | null {
  const r = spawnSync('du', ['-sk', p], { encoding: 'utf8', timeout: 10_000 });
  const kb = Number(/^(\d+)/.exec(r.stdout ?? '')?.[1]);
  return r.status === 0 && Number.isFinite(kb) ? kb * 1024 : null;
}

/** What the stage fetched: repositories new since the start inventory with a network remote, and new big files outside them. */
export function sweepDiff(start: Inventory, end: Inventory): Found[] {
  const found: Found[] = [];
  for (const [p, urls] of Object.entries(end.repos)) {
    const remote = urls[0];
    if (p in start.repos || !remote) continue;
    found.push({ path: p, kind: 'repo', remote, bytes: du(p) });
  }
  for (const [p, bytes] of Object.entries(end.big)) {
    if (p in start.big || start.ignored?.[p]?.reason === 'build-output' || found.some(f => p.startsWith(f.path + path.sep))) continue;
    found.push({ path: p, kind: 'download', bytes });
  }
  return found;
}

/**
 * The end of a stage. With no start inventory, or one that stopped at its bounds, the sweep cannot tell a path the start
 * never reached from a new one, so what it finds is a `partial` note, never a violation.
 */
export function sweepResult(start: Inventory | null, end: Inventory | null): { found: Found[]; ignored?: Ignored[]; verdict: SweepVerdict; partial?: string } {
  const found = start && end ? sweepDiff(start, end) : [];
  const ignored = start && end ? Object.entries(end.ignored ?? {}).filter(([p]) => !(p in (start.ignored ?? {})) && !(p in start.repos)).map(([p, i]) => ({ path: p, ...i })) : [];
  const partial = !start ? 'no start inventory' : start.partial ?? end?.partial;
  const verdict = found.length && !start?.partial ? 'violation' : partial ? 'partial' : 'clean';
  return { found, ...(ignored.length ? { ignored } : {}), verdict, ...(partial ? { partial } : {}) };
}

const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
const safe = (reader: string) => reader.replace(/[^a-zA-Z0-9._-]/g, '_');

/**
 * The lines a violation prints for each found path: what it is, then KEEP (never a delete command). A path or remote with a
 * control character prints JSON-quoted, so it can never start a line of its own.
 */
const control = (s: string) => /[\x00-\x1f\x7f]/.test(s);
const shownPath = (p: string) => (control(p) ? JSON.stringify(p) : q(p));

export function foundLines(stage: Stage, attempt: number, found: readonly Found[], readers: readonly string[]): string[] {
  return found.flatMap(f => {
    const unsafe = control(f.path) || control(f.remote ?? '');
    const shown = unsafe ? JSON.stringify(f.path) : q(f.path);
    return [
      `FETCH_VIOLATION: stage=${stage} attempt=${attempt} kind=${f.kind} path=${shown}${f.remote ? ` remote=${unsafe ? JSON.stringify(f.remote) : f.remote}` : ''} bytes=${f.bytes ?? 'unknown'} readers=${readers.join(',')} (attributed to the stage: Capy exposes no reader id; crew/docs/troubleshooting.md#fetch-violation)`,
      `KEEP: ${shown} (no transcript attributes it to a reader: inspect it and leave it alone)`,
    ];
  });
}

/** One line per new directory the sweep did not count as a fetch, with the reason. */
export function ignoredLines(stage: Stage, attempt: number, ignored: readonly Ignored[]): string[] {
  return ignored.map(i => {
    const remote = i.remote ? ` remote=${control(i.remote) ? JSON.stringify(i.remote) : i.remote}` : '';
    const why = i.reason === 'fixture-marker' ? `a test fixture root carrying ${FIXTURE_MARKER}` : i.reason === 'build-output' ? 'a native executable the checkout\'s committed .gitignore names exactly, which its own build writes'
      : i.reason === 'host-runtime' ? 'a byte-identical copy (size and SHA-256) of the runtime running this sweep, already on the machine'
      : i.reason === 'loopback-remote' ? 'its remote is a loopback URL (127.0.0.1, localhost or [::1])'
      : 'its remote resolves to a local path through url.<base>.insteadOf';
    return `FETCH_IGNORED: stage=${stage} attempt=${attempt} path=${shownPath(i.path)} reason=${i.reason}${remote} (${why}, so not a fetch; docs/review-policy.md#what-readers-may-fetch)`;
  });
}

/**
 * A stage's pending rerun: while a path an earlier attempt of the stage found still exists, a reader could read it and
 * sweep clean, so no stage's start dispatches a reader (and the violation stays unresolved). Nothing is moved or deleted.
 */
export function rerunBlocked(stage: Stage, s: StageSweep): string[] {
  const kept = (s.history ?? []).flatMap(h => (h.end?.found ?? []).map(f => ({ f, attempt: h.attempt }))).filter(({ f }) => fs.existsSync(f.path));
  return kept.map(({ f, attempt }) => `FETCH_RERUN_BLOCKED: stage=${stage} attempt=${s.attempt} path=${shownPath(f.path)} (attempt ${attempt} found it and it still exists, so no rerun reader starts beside it and verify refuses; stop and report the path to your Captain, and leave it alone; crew/docs/troubleshooting.md#fetch-rerun-blocked)`);
}

/**
 * Quarantine every reader of the stage's current attempt: its reply moves to <out>/quarantine/ (0600), its findings leave
 * merged.jsonl, and the ledger records which ids left. On the first attempt each slot gets a planned `<reader>#2`.
 */
export function quarantineStage(m: Manifest, stage: Stage, attempt: number): { quarantined: PassReader[]; reruns: PassReader[]; lines: string[] } {
  const dir = path.join(m.out, 'quarantine');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const quarantined = m.readers.filter(r => r.stage === stage && !r.quarantined && (r.attempt ?? 1) === attempt);
  const reruns: PassReader[] = [];
  const lines: string[] = [];
  const events = readLedger(m.ledger);
  for (const r of quarantined) {
    const file = path.join(dir, `${safe(r.reader)}.txt`);
    if (r.output && fs.existsSync(r.output)) { fs.renameSync(r.output, file); fs.chmodSync(file, 0o600); }
    let ids: string[] = [];
    if (!r.prompt_file && r.role) {
      const key = readerKey(r.role, r.name, r.slice);
      const mine = events.filter(e => e.reader === key && (e.event === 'output' || e.event === 'rendered'));
      const outputs = mine.slice(mine.findLastIndex(e => e.event === 'rendered') + 1);
      ids = outputs.flatMap(e => (Array.isArray(e.ids) ? (e.ids as string[]) : []));
      for (const e of outputs) if (typeof e.file === 'string' && /~\w{8}(?:\.\w+)?$/.test(e.file) && fs.existsSync(e.file)) fs.renameSync(e.file, path.join(dir, path.basename(e.file)));
      const gone = new Set(ids);
      if (gone.size && fs.existsSync(m.merged)) {
        const kept = fs.readFileSync(m.merged, 'utf8').split('\n').filter(l => { if (!l.trim()) return false; try { return !gone.has((JSON.parse(l) as { id: string }).id); } catch { return true; } });
        fs.writeFileSync(m.merged, kept.map(l => l + '\n').join(''), { mode: 0o600 });
      }
      appendEvent(m.ledger, { event: 'quarantined', reader: key, pass: m.pass, stage, attempt, ids, file });
    }
    Object.assign(r, { quarantined: { file, at: new Date().toISOString() }, output: undefined });
    lines.push(`QUARANTINED: reader=${r.reader} file=${file} findings_removed=${ids.length}`);
    if (attempt > 1) continue;
    const { file: _f, sha256: _s, bytes: _b, chunks: _c, findings_sha256: _fs, tree: _t, path: _p, output: _o, error: _e, state_at: _a, quarantined: _q, fetch_audit: _fa, ...plan } = r;
    const next: PassReader = { ...plan, reader: `${r.reader}#2`, title: `${r.title}#2`, state: 'planned', attempt: 2 };
    r.superseded_by = next.reader;
    reruns.push(next);
  }
  m.readers.push(...reruns);
  return { quarantined, reruns, lines };
}
