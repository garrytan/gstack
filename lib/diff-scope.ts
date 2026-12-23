/**
 * diff-scope — fast NUL-safe path classification and template-UI detection behind
 * bin/gstack-diff-scope. Preserves the exact nine SCOPE_* boolean categories,
 * _data_file/_auth_path rules, GST-1718 template-UI content arm, and exit-2
 * SCOPE_ERROR=unmatched contract while classifying 250k+ paths in milliseconds.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { baseContainsHead, defaultBaseBranch, noDefaultBaseLine } from './default-base';
import { resultLine } from './result-codes';
import { spawnSync } from './spawn-sync';
import {
  TEMPLATE_TAG_ERE,
  TEST_PATH_ERE,
  isFrontendPath,
  isTemplateCandidate,
} from './frontend-scope';

export interface ScopeFlags {
  frontend: boolean;
  backend: boolean;
  prompts: boolean;
  tests: boolean;
  docs: boolean;
  config: boolean;
  migrations: boolean;
  api: boolean;
  auth: boolean;
}

export interface ScopeResult {
  flags: ScopeFlags;
  fileCount: number;
  unmatchedCount: number;
  unmatchedSample: string[];
  templateCandidates: string[];
}

const TEST_PATH_RE = new RegExp(TEST_PATH_ERE);
const TEST_GLOB_RE = /\.(?:test|spec)\.|_(?:test|spec)\.|^(?:test|tests|spec|__tests__|cypress|e2e)\/|^(?:.*\/)?conftest\.py$/s;
const PROMPTS_RE = /prompt_builder|generation_service|writer_service|designer_service|evaluator|scorer|classifier_service|analyzer|(?:voice|writing|prompt|token)[\s\S]*\.rb$|^app\/services\/(?:chat_tools|x_thread_tools)\/|^config\/system_prompts\//;
const MIGRATIONS_RE = /^(?:db\/migrate\/|migrations\/|alembic\/|prisma\/migrations\/|db\/data\/|data_migrations\/)|\/(?:migrations|data_migrations)\//;
const API_RE = /^(?:api\/|openapi\.|swagger\.)|\/api\/|controller|route|endpoint|\.(?:graphql|gql)$/;
const AUTH_DIRECT_RE = /jwt|permission|role|(?:-Info\.plist|\.(?:entitlements|xcprivacy))$/;
const DATA_FILE_RE = /\.(json|jsonl|ndjson|csv|tsv|png|jpe?g|gif|webp|bmp|ico|avif)$/i;
const DATA_CONFIG_RE = /(^|\/)\.github\/|(^|\/)config\/|(^|\/)\.[^/]+$|(^|\/)[^/]+\.config\.[^/]+$|^\.gstack\//i;

const CONFIG_ROOT_FILES = new Set([
  'package.json', 'package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb',
  'Gemfile', 'Gemfile.lock',
  'requirements.txt', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'composer.json',
]);
const CONFIG_ANY_BASENAMES = new Set([
  'pubspec.lock',
  'Package.swift', 'Package.resolved',
  'Podfile', 'Podfile.lock',
  'Cartfile', 'Cartfile.resolved',
]);
const CONFIG_EXTS = new Set([
  '.yml', '.yaml',
  '.pbxproj', '.xcconfig', '.xcscheme', '.xcworkspacedata', '.xctestplan',
  '.plist', '.entitlements', '.xcprivacy',
]);
const BACKEND_EXTS = new Set([
  '.rb', '.py', '.go', '.rs', '.java', '.php', '.ex', '.exs',
  '.ts', '.js', '.mjs', '.cjs', '.mts', '.cts',
]);
const AUTH_SKIP_TOKENS = new Set([
  'author', 'authors', 'authored', 'authoring', 'authorship',
  'authority', 'authorities', 'coauthor', 'coauthors',
]);

const MARKUP_LINE_RE = new RegExp(
  `${TEMPLATE_TAG_ERE.replace('[[:space:]]', '[^\\S\\n]')}|(^|[^A-Za-z0-9_$])</?[a-z][a-z0-9-]*([^\\S\\n]|[/>]|$)|(^|[^A-Za-z0-9_-])(class|style)=`,
);
const DIFF_HEADER_RE = /^(\+\+\+|---) (a\/|b\/|\/dev\/null)/;
const DIFF_COMMENT_RE = /^[+-][ \t]*(?:\/\/|\/\*|\*)/;
const TPL_TAG_BEFORE_TICK_RE = /(^|[^A-Za-z0-9_$.])(html|css|svg)[ \t]*$/;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const UNMATCHED_LIMIT = 50;
const GIT_CHUNK_BYTES = 24_000;
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export function isDataFile(relPath: string): boolean {
  return DATA_FILE_RE.test(relPath) && !DATA_CONFIG_RE.test(relPath);
}

export function isAuthPath(relPath: string): boolean {
  if (!/auth/i.test(relPath)) return false;
  const split = relPath.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  for (const raw of split.split(/[^a-zA-Z0-9]+/)) {
    if (!raw) continue;
    const t = raw.toLowerCase();
    if (AUTH_SKIP_TOKENS.has(t)) continue;
    if (t.includes('auth')) return true;
  }
  return false;
}

export function createScopeAccumulator() {
  const flags: ScopeFlags = {
    frontend: false,
    backend: false,
    prompts: false,
    tests: false,
    docs: false,
    config: false,
    migrations: false,
    api: false,
    auth: false,
  };
  let fileCount = 0;
  let unmatchedCount = 0;
  const unmatchedTop: string[] = [];
  const tplCandidates = new Set<string>();

  function insertUnmatched(f: string): void {
    unmatchedCount++;
    if (unmatchedTop.length >= UNMATCHED_LIMIT && f >= unmatchedTop[UNMATCHED_LIMIT - 1]!) return;
    let lo = 0;
    let hi = unmatchedTop.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (unmatchedTop[mid]! < f) lo = mid + 1;
      else hi = mid;
    }
    if (unmatchedTop[lo] === f) return;
    unmatchedTop.splice(lo, 0, f);
    if (unmatchedTop.length > UNMATCHED_LIMIT) unmatchedTop.pop();
  }

  function add(f: string): void {
    if (!f) return;
    fileCount++;
    const slash = f.lastIndexOf('/');
    const base = slash >= 0 ? f.slice(slash + 1) : f;
    const dot = base.lastIndexOf('.');
    const ext = dot >= 0 ? base.slice(dot) : '';

    const mFrontend = isFrontendPath(f);
    const mPrompts = PROMPTS_RE.test(f);
    const mTests = TEST_GLOB_RE.test(f) || TEST_PATH_RE.test(f);
    const mDocs = ext === '.md';
    const mConfig = CONFIG_ROOT_FILES.has(f)
      || CONFIG_ANY_BASENAMES.has(base)
      || CONFIG_EXTS.has(ext)
      || f.startsWith('.github/')
      || f.startsWith('.gstack/');
    const mMigrations = MIGRATIONS_RE.test(f);
    const mApi = API_RE.test(f);
    let mAuth = AUTH_DIRECT_RE.test(f) || base === 'Info.plist';
    if (!mAuth && f.includes('session') && !isDataFile(f)) mAuth = true;
    if (!mAuth && isAuthPath(f)) mAuth = true;
    let mBackend = !mFrontend && BACKEND_EXTS.has(ext);
    if (ext === '.dart' || (ext === '.swift' && base !== 'Package.swift')) mBackend = true;

    if (mFrontend) {
      flags.frontend = true;
      if (tplCandidates.size) tplCandidates.clear();
    } else if (!flags.frontend && isTemplateCandidate(f)) {
      tplCandidates.add(f);
    }
    if (mPrompts) flags.prompts = true;
    if (mTests) flags.tests = true;
    if (mDocs) flags.docs = true;
    if (mConfig) flags.config = true;
    if (mMigrations) flags.migrations = true;
    if (mApi) flags.api = true;
    if (mAuth) flags.auth = true;
    if (mBackend) flags.backend = true;

    if (!mFrontend && !mPrompts && !mTests && !mDocs && !mConfig && !mMigrations && !mApi && !mAuth && !mBackend && !isDataFile(f)) {
      insertUnmatched(f);
    }
  }

  function finish(): ScopeResult {
    return {
      flags,
      fileCount,
      unmatchedCount,
      unmatchedSample: unmatchedTop,
      templateCandidates: flags.frontend ? [] : [...tplCandidates],
    };
  }

  return { add, finish };
}

export function classifyScopePaths(paths: Iterable<string>): ScopeResult {
  const acc = createScopeAccumulator();
  for (const p of paths) acc.add(p);
  return acc.finish();
}

export function templateTaggedLines(source: string): Set<number> {
  const out = new Set<number>();
  if (!source) return out;
  const lines = source.split('\n');
  const st: Array<'T' | 'U' | 'E'> = [];
  const dep: number[] = [];
  let tags = 0;
  let blk = false;

  for (let ln = 0; ln < lines.length; ln++) {
    const line = lines[ln]!;
    const n = line.length;
    let hit = tags > 0;
    let i = 0;
    while (i < n) {
      const c = line[i]!;
      const top = st.length ? st[st.length - 1] : '';
      if (blk) {
        if (c === '*' && line[i + 1] === '/') { blk = false; i += 2; } else i++;
        continue;
      }
      if (top === 'T' || top === 'U') {
        if (c === '\\') { i += 2; continue; }
        if (c === '`') { if (top === 'T') tags--; st.pop(); dep.pop(); i++; continue; }
        if (c === '$' && line[i + 1] === '{') { st.push('E'); dep.push(0); i += 2; continue; }
        i++;
        continue;
      }
      if (c === '"' || c === "'") {
        const q = c;
        i++;
        while (i < n && line[i] !== q) {
          if (line[i] === '\\') i++;
          i++;
        }
        i++;
        continue;
      }
      if (c === '/' && line[i + 1] === '/') break;
      if (c === '/' && line[i + 1] === '*') { blk = true; i += 2; continue; }
      if (c === '{' && top === 'E') { dep[dep.length - 1]!++; i++; continue; }
      if (c === '}' && top === 'E') {
        if (dep[dep.length - 1] === 0) { st.pop(); dep.pop(); } else dep[dep.length - 1]!--;
        i++;
        continue;
      }
      if (c === '`') {
        if (TPL_TAG_BEFORE_TICK_RE.test(line.slice(0, i))) {
          st.push('T');
          dep.push(0);
          tags++;
          hit = true;
        } else {
          st.push('U');
          dep.push(0);
        }
        i++;
        continue;
      }
      i++;
    }
    if (hit) out.add(ln + 1);
  }
  return out;
}

export function diffTouchesTaggedLines(diffText: string, oldLines: ReadonlySet<number>, newLines: ReadonlySet<number>): boolean {
  for (const line of diffText.split('\n')) {
    const m = HUNK_HEADER_RE.exec(line);
    if (!m) continue;
    const os = Number(m[1]);
    const oc = m[2] === undefined ? 1 : Number(m[2]);
    const ns = Number(m[3]);
    const nc = m[4] === undefined ? 1 : Number(m[4]);
    for (let k = 0; k < oc; k++) if (oldLines.has(os + k)) return true;
    for (let k = 0; k < nc; k++) if (newLines.has(ns + k)) return true;
  }
  return false;
}

function byteChunks(paths: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < paths.length;) {
    const chunk: string[] = [];
    for (let bytes = 0; i < paths.length && (!chunk.length || bytes + Buffer.byteLength(paths[i]!) + 1 <= GIT_CHUNK_BYTES); i++) {
      chunk.push(paths[i]!);
      bytes += Buffer.byteLength(paths[i]!) + 1;
    }
    chunks.push(chunk);
  }
  return chunks;
}

function runGit(root: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', '--literal-pathspecs', '-C', root, ...args], {
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    env,
  });
  return r.status === 0 ? (r.stdout ?? '') : '';
}

function diffHasMarkup(diffText: string): boolean {
  for (const line of diffText.split('\n')) {
    if (!line || (line[0] !== '+' && line[0] !== '-')) continue;
    if (DIFF_HEADER_RE.test(line) || DIFF_COMMENT_RE.test(line)) continue;
    if (MARKUP_LINE_RE.test(line)) return true;
  }
  return false;
}

export function detectTemplateFrontend(
  root: string,
  baseSha: string,
  headRef: string | undefined,
  candidates: readonly string[],
  env?: NodeJS.ProcessEnv,
): boolean {
  if (!candidates.length || !baseSha) return false;
  const mb = runGit(root, ['merge-base', baseSha, headRef || 'HEAD'], env).trim() || baseSha;
  const tplFiles = new Set<string>();
  const headPrefix = headRef ? `${headRef}:` : '';
  const mbPrefix = `${mb}:`;

  for (const chunk of byteChunks(candidates)) {
    const headHits = headRef
      ? runGit(root, ['grep', '-l', '-z', '-E', '-e', TEMPLATE_TAG_ERE, headRef, '--', ...chunk], env)
      : runGit(root, ['grep', '-l', '-z', '-E', '--untracked', '-e', TEMPLATE_TAG_ERE, '--', ...chunk], env);
    for (const raw of headHits.split('\0')) {
      if (!raw) continue;
      tplFiles.add(headPrefix && raw.startsWith(headPrefix) ? raw.slice(headPrefix.length) : raw);
    }
    const baseHits = runGit(root, ['grep', '-l', '-z', '-E', '-e', TEMPLATE_TAG_ERE, mb, '--', ...chunk], env);
    for (const raw of baseHits.split('\0')) {
      if (!raw) continue;
      tplFiles.add(raw.startsWith(mbPrefix) ? raw.slice(mbPrefix.length) : raw);
    }
  }
  if (!tplFiles.size) return false;

  const files = [...tplFiles];
  const range = headRef ? `${baseSha}...${headRef}` : mb;
  for (const chunk of byteChunks(files)) {
    if (!headRef && runGit(root, ['ls-files', '--others', '--exclude-standard', '--', ...chunk], env).trim()) return true;
    const d = runGit(root, ['diff', '-U0', range, '--', ...chunk], env);
    if (diffHasMarkup(d)) return true;
  }

  for (const f of files) {
    const oldSrc = runGit(root, ['show', `${mb}:${f}`], env);
    const oldLines = templateTaggedLines(oldSrc);
    let newSrc = '';
    if (headRef) {
      newSrc = runGit(root, ['show', `${headRef}:${f}`], env);
    } else {
      try { newSrc = fs.readFileSync(path.join(root, f), 'utf8'); } catch { newSrc = ''; }
    }
    const newLines = templateTaggedLines(newSrc);
    if (!oldLines.size && !newLines.size) continue;
    const fd = runGit(root, ['diff', '-U0', range, '--', f], env);
    if (diffTouchesTaggedLines(fd, oldLines, newLines)) return true;
  }
  return false;
}

export function formatScopeOutput(result: ScopeResult): { stdout: string; exitCode: number } {
  const { flags, unmatchedCount, unmatchedSample } = result;
  const lines = [
    `SCOPE_FRONTEND=${flags.frontend}`,
    `SCOPE_BACKEND=${flags.backend}`,
    `SCOPE_PROMPTS=${flags.prompts}`,
    `SCOPE_TESTS=${flags.tests}`,
    `SCOPE_DOCS=${flags.docs}`,
    `SCOPE_CONFIG=${flags.config}`,
    `SCOPE_MIGRATIONS=${flags.migrations}`,
    `SCOPE_API=${flags.api}`,
    `SCOPE_AUTH=${flags.auth}`,
  ];
  const anyMatched = flags.frontend || flags.backend || flags.prompts || flags.tests
    || flags.docs || flags.config || flags.migrations || flags.api || flags.auth;
  if (unmatchedCount > 0 && !anyMatched) {
    lines.push('SCOPE_ERROR=unmatched');
    for (const u of unmatchedSample) {
      const safe = u.replace(/[\x00-\x1f\x7f\u2028\u2029]/g, (c) => JSON.stringify(c).slice(1, -1));
      lines.push(`# unmatched: ${safe}`);
    }
    return { stdout: lines.join('\n') + '\n', exitCode: 2 };
  }
  return { stdout: lines.join('\n') + '\n', exitCode: 0 };
}

const NOT_BRANCH_RE = /^[0-9a-f]{7,64}$|[~^]|@\{|^[A-Z_]*HEAD$|^refs\//;

function gitOut(cwd: string, args: string[], env: NodeJS.ProcessEnv, timeout = 30_000): { ok: boolean; stdout: string } {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, stdout: r.stdout ?? '' };
}

const GIT_PATH_LIST_MAX_BUFFER = 256 * 1024 * 1024;

interface GitBufResult {
  ok: boolean;
  buf: Buffer;
  enobufs: boolean;
  error?: string;
}

function gitBuf(cwd: string, args: string[], env: NodeJS.ProcessEnv, timeout = 60_000, maxBuffer = GIT_PATH_LIST_MAX_BUFFER): GitBufResult {
  const r = spawnSync('git', args, { cwd, env, timeout, maxBuffer });
  const errCode = (r.error as NodeJS.ErrnoException | undefined)?.code;
  const enobufs = errCode === 'ENOBUFS';
  if (r.error || r.status !== 0) {
    const why = r.error ? (errCode ? `${errCode}: ${r.error.message}` : r.error.message) : `exit ${r.status ?? r.signal ?? 'unknown'}`;
    return { ok: false, buf: Buffer.alloc(0), enobufs, error: why };
  }
  if (!r.stdout) return { ok: true, buf: Buffer.alloc(0), enobufs: false };
  return { ok: true, buf: Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout), enobufs: false };
}

function emptyFlagsOutput(errorCode: string, comment: string): { stdout: string; exitCode: number } {
  return {
    stdout: [
      'SCOPE_FRONTEND=false',
      'SCOPE_BACKEND=false',
      'SCOPE_PROMPTS=false',
      'SCOPE_TESTS=false',
      'SCOPE_DOCS=false',
      'SCOPE_CONFIG=false',
      'SCOPE_MIGRATIONS=false',
      'SCOPE_API=false',
      'SCOPE_AUTH=false',
      `SCOPE_ERROR=${errorCode}`,
      `# ${comment}`,
      '',
    ].join('\n'),
    exitCode: 2,
  };
}

/**
 * Native twin of bin/gstack-diff-scope: resolves base, checks reachability and
 * BASE_CONTAINS_HEAD, collects NUL-delimited changed paths, classifies them and
 * runs the GST-1718 template-UI arm in-process (zero bash / nested bun spawns).
 */
export function runDiffScope(
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; maxPathBufferBytes?: number } = {},
): { stdout: string; exitCode: number } {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  let base = args[0] ?? '';
  let noDefault = '';
  if (!base) {
    const found = defaultBaseBranch(cwd, undefined, env);
    if (found.branch) base = found.branch;
    else if (found.skipped) noDefault = noDefaultBaseLine(found.skipped);
    else base = 'main';
  }
  const hasHeadFlag = args[1] === '--head';
  const headRef = hasHeadFlag ? (args[2] ?? '') : '';
  const mergedHead = Boolean(headRef && args[3] === '--merged');

  const commit = (ref: string) => {
    const r = gitOut(cwd, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], env);
    return r.ok ? r.stdout.trim() : '';
  };
  const sharesMergeBase = (a: string, b: string) => gitOut(cwd, ['merge-base', a, b], env).ok;
  const remotes = gitOut(cwd, ['remote'], env).stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);

  if (base) {
    const qualified = base.startsWith('origin/') || remotes.some(r => base.startsWith(`${r}/`));
    if (!NOT_BRANCH_RE.test(base) && !qualified) {
      const originRef = `refs/remotes/origin/${base}`;
      if (commit(originRef) && sharesMergeBase(originRef, headRef || 'HEAD')) {
        base = originRef;
      }
    }
  }

  if (!base) return emptyFlagsOutput('no_base', noDefault);

  const isBranchName = (ref: string) => !/^refs\/|[~^]|@\{|(?:^|_)HEAD$|^[0-9a-f]{7,64}$/.test(ref);
  const resolveBase = (ref: string, head: string): string => {
    if (!isBranchName(ref)) return commit(ref);
    const directRemote = commit(`refs/remotes/${ref}`);
    if (directRemote) return directRemote;
    const loc = commit(`refs/heads/${ref}`);
    const order: string[] = [];
    if (remotes.includes('origin')) order.push('origin');
    if (loc) order.push(':local');
    for (const r of remotes) if (r !== 'origin') order.push(r);
    for (const entry of order) {
      const sha = entry === ':local' ? loc : commit(`refs/remotes/${entry}/${ref}`);
      if (sha && sharesMergeBase(sha, head)) return sha;
    }
    if (loc) return loc;
    return commit(ref);
  };

  const baseSha = resolveBase(base, headRef || 'HEAD');
  if (!baseSha) {
    return emptyFlagsOutput('no_base', `base ref '${base}' is not resolvable — shallow checkout or missing fetch. Run: git fetch origin ${base}`);
  }

  if (!mergedHead && gitOut(cwd, ['merge-base', '--is-ancestor', headRef || 'HEAD', baseSha], env).ok) {
    const why = baseContainsHead(cwd, base, headRef || 'HEAD', env);
    if (why) return emptyFlagsOutput('base_contains_head', resultLine('gstack-diff-scope', 'BASE_CONTAINS_HEAD', why));
  }

  if (headRef || hasHeadFlag) {
    if (!headRef || !commit(headRef)) {
      return emptyFlagsOutput('no_head', `--head '${headRef}' is not a commit in this repository`);
    }
    if (!sharesMergeBase(baseSha, headRef)) {
      return emptyFlagsOutput('no_merge_base', `'${base}' and '${headRef}' share no merge base`);
    }
  }

  const pathMaxBuf = opts.maxPathBufferBytes ?? GIT_PATH_LIST_MAX_BUFFER;
  const acc = createScopeAccumulator();
  const feedNul = (buf: Buffer) => {
    if (buf.length === 0) return;
    let start = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0) {
        if (i > start) acc.add(buf.subarray(start, i).toString('utf8'));
        start = i + 1;
      }
    }
    if (start < buf.length) acc.add(buf.subarray(start).toString('utf8'));
  };

  if (headRef) {
    const committed = gitBuf(cwd, ['diff', '--no-renames', '-z', `${baseSha}...${headRef}`, '--name-only'], env, 60_000, pathMaxBuf);
    if (!committed.ok) {
      return emptyFlagsOutput('diff_failed', `git diff --name-only failed (${committed.error ?? 'unknown error'})`);
    }
    feedNul(committed.buf);
  } else {
    let committed = gitBuf(cwd, ['diff', '--no-renames', '-z', `${baseSha}...HEAD`, '--name-only'], env, 60_000, pathMaxBuf);
    if (!committed.ok && !committed.enobufs) {
      committed = gitBuf(cwd, ['diff', '--no-renames', '-z', baseSha, '--name-only'], env, 60_000, pathMaxBuf);
    }
    if (!committed.ok) {
      return emptyFlagsOutput('diff_failed', `git diff --name-only failed (${committed.error ?? 'unknown error'})`);
    }
    feedNul(committed.buf);
    const worktree = gitBuf(cwd, ['diff', '--no-renames', '-z', 'HEAD', '--name-only'], env, 60_000, pathMaxBuf);
    if (!worktree.ok) {
      if (worktree.enobufs || Boolean(commit('HEAD'))) {
        return emptyFlagsOutput('diff_failed', `git diff HEAD --name-only failed (${worktree.error ?? 'unknown error'})`);
      }
    } else {
      feedNul(worktree.buf);
    }
    const untracked = gitBuf(cwd, ['ls-files', '-z', '--others', '--exclude-standard'], env, 60_000, pathMaxBuf);
    if (!untracked.ok) {
      return emptyFlagsOutput('diff_failed', `git ls-files failed (${untracked.error ?? 'unknown error'})`);
    }
    feedNul(untracked.buf);
  }

  const res = acc.finish();
  if (!res.flags.frontend && res.templateCandidates.length > 0 && baseSha) {
    const root = gitOut(cwd, ['rev-parse', '--show-toplevel'], env).stdout.trim() || cwd;
    if (detectTemplateFrontend(root, baseSha, headRef || undefined, res.templateCandidates, env)) {
      res.flags.frontend = true;
    }
  }
  return formatScopeOutput(res);
}

async function runCli(): Promise<number> {
  const argv = process.argv.slice(2);
  let baseSha = '';
  let headRef: string | undefined;
  let rootArg = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--base-sha' && argv[i + 1] !== undefined) baseSha = argv[++i]!;
    else if (argv[i] === '--head' && argv[i + 1] !== undefined) headRef = argv[++i]!;
    else if (argv[i] === '--root' && argv[i + 1] !== undefined) rootArg = argv[++i]!;
  }

  const acc = createScopeAccumulator();
  let carry: Buffer = Buffer.alloc(0);
  for await (const raw of process.stdin) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    let start = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0) {
        if (i > start) acc.add(buf.subarray(start, i).toString('utf8'));
        start = i + 1;
      }
    }
    carry = start < buf.length ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0);
  }
  if (carry.length) acc.add(carry.toString('utf8'));

  const res = acc.finish();
  if (!res.flags.frontend && res.templateCandidates.length > 0 && baseSha) {
    const root = rootArg || runGit(process.cwd(), ['rev-parse', '--show-toplevel']).trim() || process.cwd();
    if (detectTemplateFrontend(root, baseSha, headRef, res.templateCandidates)) {
      res.flags.frontend = true;
    }
  }
  const formatted = formatScopeOutput(res);
  process.stdout.write(formatted.stdout);
  return formatted.exitCode;
}

if (import.meta.main) {
  runCli().then(code => { process.exitCode = code; }).catch(err => {
    process.stderr.write(`diff-scope: ${(err as Error)?.message ?? String(err)}\n`);
    process.exitCode = 1;
  });
}
