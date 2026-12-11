/**
 * review-exclude — the base policy's review_exclude_paths applied to one range, and the
 * bounded read of each reviewer's diff (docs/ship-policy.md#review-exclude-paths, GST-508).
 *
 * The policy is read at the base commit the caller already resolved (loadPolicyAt), never
 * from the head: a branch cannot exclude its own files. Git owns the glob dialect: every
 * matched path comes from `git diff --raw -z` under one `:(top,glob)<pattern>` pathspec
 * per pattern (untracked files never count), so the receipt, the plan line and what
 * readers see are one set. A matched file is excluded only when it is
 * content (data, docs, binary or a .log) that no rule keeps; every kept file carries one
 * stable reason. Applied patterns become `:(top,exclude,glob)` pathspecs on every reader,
 * and kept files under them come back through a second `:(top,literal)` command, because a
 * git exclude beats any positive pathspec. That second command is bounded by its argument
 * bytes: a pattern whose kept files would pass KEEP_ARG_MAX_BYTES on it refuses the plan
 * (REVIEW_EXCLUDE_KEEP_TOO_LARGE) instead of being dropped (GST-3158). A file the base policy's
 * review_content_patterns also matches is content whatever its extension, unless it stays code anyway (declaredData): the policy says so.
 *
 * A file kept only for a secret line (a line that names a credential and carries a value, secretValueLine;
 * no other reason, under an applied pattern, gate scan and consumer scan both read) is also listed in `excerpt`: pass readers
 * get its matched lines in context (lib/review-secret-excerpt.ts, GST-1447) instead of the whole file, readSelection counts
 * only that excerpt, and no reader's command names it, so it does not count toward the bound (GST-1967). A data file kept
 * only because the gate scan tagged it (gateData: a .jsonl, .ndjson, .csv, .tsv or .log file, or a .json under a results
 * tree, off every gate floor, not renamed, kept for no other reason, and every tag instance one added line's own tag) is
 * excerpted the same way, its tagged lines in context (GST-3273, harness-evals#494); anything else stays whole.
 *
 * readSelection reads one reader's diff once, with a timeout, and counts its bytes;
 * gstack-review-dispatch stops with REVIEW_DIFF_TOO_LARGE above REVIEW_DIFF_MAX_BYTES, naming the largest files, and
 * with REVIEW_DIFF_UNREADABLE when git fails, before it writes a manifest or a brief.
 */
import { spawnSync } from './spawn-sync';
import { shellArg } from './run-evidence';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gitDiffInParts } from './diff-parts';
import { collectLive, tokenShebangAt } from './review-collect';
import { classifyPath as gateFloor, parseGateIntegrityBlock } from './gate-diff/classify';
import { readClaudeMd, splitDiffGitLine, unquoteGitPath } from './gate-diff/git';
import { lineTags, swallowsAcrossLines, tagHunk } from './gate-diff/tags';
import { DATA_PATH, classifyPath, isAgentProse, isDataConfig, isGatePath, type PathLines } from './review-depth';
import { scan } from './redact-engine';
import { shannonEntropy } from './redact-patterns';
import { KEY_NAME, RESULTS_TREE, SECRET_LINE, TOKEN_PATH, TOKEN_SOURCE, hashManifest, secretPath } from './review-risk';
import { secretExcerpt } from './review-secret-excerpt';
import { cmpVersion, parseVersion } from './version-source';
import { REVIEW_EXCLUDE_KEY_VERSION, SHIP_POLICY_PATH, excludeListTooLarge, isUnavailable, policyUnavailableLine } from './ship-policy';
import { fixedIndex, select, type Matched } from './review-exclude-match';
import { loadPolicyAt } from './ship-policy-at';
import { resolveStateRoot } from './state-root';
import { vendoredCacheRoot, vendoredPolicy, vendoredSelection, type VendoredSelection } from './review-vendored'; import { builtCacheRoot, builtDisclosure, builtExcludeLines, builtPolicy, builtProtectedPaths, builtSelection, type BuiltSelection } from './review-built';
/** The most diff bytes one reader is handed (about 500K tokens); above it the pass stops instead of truncating. */
export const REVIEW_DIFF_MAX_BYTES = 2_000_000;
/** The most argument bytes one git command, or the kept-file command a reader runs, may carry (under Windows' 32,767-character command line). */
export const KEEP_ARG_MAX_BYTES = 24_000;
/** How long one reader's `git diff` may run. */
export const REVIEW_DIFF_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 256 * 1024 * 1024;
const BLOB_BATCH_MAX_BYTES = 1024 * 1024;
const BLOB_BATCH_BYTES = 64 * 1024 * 1024;
export const KEPT_REASONS = ['policy-dir', 'gate-path', 'executable', 'agent-prose', 'config', 'gate-tagged', 'code', 'secret-line', 'named-by-code', 'consumer-scan-unavailable', 'gate-scan-unavailable', 'link'] as const;
export type KeptReason = (typeof KEPT_REASONS)[number];

/** What the receipt records and the queue and carry compare (by `digest`, never by `source`). */
export interface ExcludeRecord {
  source: string; patterns: string[]; applied: string[]; unmatched: string[];
  excluded: number; excluded_bytes: number; kept: number; gate_tagged: string[]; patterns_sha256: string; list_sha256: string; digest: string;
  /** Excluded files that are verified vendored upstream files (docs/vendored-code.md) or deterministic built outputs (docs/ship-policy.md#review-built); absent when none are. */
  vendored?: number; built?: number;
}
export interface ActiveExclusion {
  state: 'active'; record: ExcludeRecord; excluded: Set<string>; specs: string[]; keep: string[];
  /** The kept files (a subset of keep, as `:(top,literal)` items) whose only reason is a secret line, or gate tags on data lines: pass readers get an excerpt. */
  excerpt: string[];
  kept: Array<{ path: string; reason: KeptReason }>; content: Record<ContentKind, number>; references: Array<{ prefix: string; files: string[] }>;
  /** The base policy's review_vendored and review_built checks over the matched files; absent when the base declares none. */
  vendored?: VendoredSelection | { error: string }; built?: BuiltSelection | { error: string };
}
export type Exclusion =
  | { state: 'none' }
  | { state: 'head-only'; patterns: string[]; source: string }
  | { state: 'fallback'; source: string; errors: string[] }
  | { state: 'refused'; code: 'POLICY_SOURCE_UNAVAILABLE' | 'POLICY_INVALID' | 'REVIEW_DIFF_UNREADABLE' | 'REVIEW_EXCLUDE_KEEP_TOO_LARGE'; lines: string[] }
  | ActiveExclusion;

export interface ExcludeInput {
  root: string;
  /** The base commit whose policy applies, and the ref it was resolved from (origin/<base> or <base>). */
  baseSha: string; ref: string;
  /** The merge base, and the head commit; no head reads the working tree with untracked files. */
  mergeBase: string; head?: string;
  /** The collector's per-path lines (binary flags), diff lines, and executables (lib/review-collect.ts). */
  perPath: readonly PathLines[]; added: Record<string, readonly string[]>; removed?: Record<string, readonly string[]>; executables?: readonly string[];
  /** Skill directory names (commit mode) or the repository root (live): markdown in a skill directory is code. */
  classRoot: string | readonly string[];
  /** Paths whose hunks the gate scan tagged; null when unknown. */
  gateTagged?: ReadonlySet<string> | null;
  /** The command name the refusal lines start with. */
  context: string;
  /** Fetch review_vendored upstreams into the cache first (gstack-review-plan); builtExec runs base-declared review_built commands only when explicitly authorized. */
  vendoredFetch?: boolean; builtExec?: boolean;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Every credential name on a line: SECRET_LINE, and a key name given a value (`OPENAI_API_KEY=`, `"GH_TOKEN": `). */
const SECRET_NAMES = [...SECRET_LINE, new RegExp(String.raw`\b${KEY_NAME}['"]?\s*[=:]`)].map(r => new RegExp(r.source, `${r.flags}g`));
/** A variable reference (`$X`, `${X}`): a name, never a value. */
const VARIABLE_REFERENCE = /\$\{?[A-Za-z_]\w*\}?/g;
/** An unprefixed credential-shaped run (base64, base64url, a random token): 20+ characters mixing upper case, lower case and digits. */
const VALUE_TOKEN = /[A-Za-z0-9+/_=-]{20,}/g;
const valueToken = (text: string) => [...text.replace(VARIABLE_REFERENCE, ' ').matchAll(VALUE_TOKEN)].some(([t]) => /[A-Z]/.test(t) && /[a-z]/.test(t) && /\d/.test(t) && shannonEntropy(t) >= 3.5);
/**
 * Whether one changed line of excludable content holds a credential value, so its file is kept (GST-1967): it names a
 * credential, and the credential scan (the secrets check, with #4157's env-read rule) finds a secret anywhere on the line,
 * or a credential-shaped run follows a name within 200 characters. A line that only names one (`${OPENAI_API_KEY}`,
 * `process.env.X`, `os.environ["X"]`, a keychain) holds no value.
 */
export function secretValueLine(p: string, line: string): boolean {
  return secretValueSpans(p, line) !== null;
}
/**
 * Where secretValueLine finds a credential value on a line: for each name a credential-shaped run follows, the name and the
 * 200 characters the run may start in; [] when only the credential scan finds the value; null when the line holds none.
 */
export function secretValueSpans(p: string, line: string): Array<[number, number]> | null {
  const names = SECRET_NAMES.flatMap(r => [...line.matchAll(r)].map(m => [m.index, m.index + m[0].length] as [number, number]));
  if (!names.length) return null;
  const valued = names.filter(([, e]) => valueToken(line.slice(e, e + 200)));
  if (valued.length) return valued.map(([s, e]) => [s, e + 200]);
  return scan(line, { processEnv: {}, sourcePath: p }).findings.some(f => f.category === 'secret' && f.severity !== 'LOW') ? [] : null;
}
/** The list_sha256 of a selection that holds no file: no pattern matched the range, so applied, excluded and kept are all empty. */
export const EMPTY_LIST_SHA256 = sha256(JSON.stringify({ applied: [], excluded: [], kept: [] }));
/** A recorded selection's list hash (applied patterns, excluded files, kept files with their reasons) when its digest is built from it; null otherwise. */
export const recordedList = (r: Partial<Pick<ExcludeRecord, 'patterns_sha256' | 'list_sha256' | 'digest'>>) => (r.list_sha256 && r.digest === sha256(`${r.patterns_sha256}\n${r.list_sha256}`) ? r.list_sha256 : null);
const shellQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
const literal = (p: string) => `:(top,literal)${p}`;
const argBytes = (paths: Iterable<string>) => { let n = 0; for (const p of paths) n += Buffer.byteLength(shellQuote(literal(p))) + 1; return n; };
/** The data files a gate-tagged file may be cut on (GST-3273), beside a .json under a results tree; a review_content_patterns declaration alone never qualifies one. */
const GATE_DATA = /\.(?:jsonl|ndjson|csv|tsv|log)$/i;

/**
 * Whether every gate tag in a file's added lines is one line's own tag (lineTags), so an excerpt of those lines shows every
 * instance (GST-3273): at least one line is tagged, the multi-line detector finds nothing across the added lines, and the
 * untagged lines, scanned together as one hunk, tag nothing. Its caller has already ruled out renames and floor paths, where
 * removed lines and floor-only rules can tag a file.
 */
function singleLineTags(p: string, added: readonly string[]): boolean {
  const adds = added.map(l => l.replace(/\r$/, ''));
  const rest = adds.filter(l => !lineTags(l, p).tags.length);
  return rest.length < adds.length && !swallowsAcrossLines(adds) && !tagHunk({ header: '', lines: rest.map(text => ({ kind: 'add' as const, text })) }, { floor: null, path: p, allPaths: new Set([p]) }).tags.length;
}

/** The paths the range renames into, as the gate scan's `git diff -M` pairs them; null when git cannot list them. */
function renamedPaths(i: ExcludeInput): Set<string> | null {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '-M', '--name-status', '-z', '--diff-filter=R', i.mergeBase, ...(i.head ? [i.head] : [])], { cwd: i.root, encoding: 'utf8', timeout: 120_000, maxBuffer: MAX_BUFFER });
  if (r.status !== 0 || typeof r.stdout !== 'string') return null;
  const parts = r.stdout.split('\0');
  const out = new Set<string>();
  for (let k = 0; k + 2 < parts.length; k += 3) out.add(parts[k + 2]!);
  return out;
}

/** `paths` in order, split so each chunk's literal pathspecs (`size` bytes each) stay within KEEP_ARG_MAX_BYTES (one path past it is its own chunk). */
export function argChunks(paths: readonly string[], size = (p: string) => argBytes([p])): string[][] {
  const chunks: string[][] = [];
  let bytes = Infinity;
  for (const p of paths) {
    const n = size(p);
    if (bytes + n > KEEP_ARG_MAX_BYTES) { chunks.push([]); bytes = 0; }
    chunks[chunks.length - 1]!.push(p);
    bytes += n;
  }
  return chunks;
}

function git(root: string, args: string[], input?: string, env?: NodeJS.ProcessEnv): { ok: boolean; status: number | null; out: string; err: string } {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: root, input, env, encoding: 'utf8', timeout: 120_000, maxBuffer: MAX_BUFFER });
  return { ok: r.status === 0, status: r.status, out: r.stdout ?? '', err: (r.stderr ?? '').trim() };
}

/** The patterns a policy text declares, or [] for anything unreadable: only a notice reads the head's copy. */
function declared(text: string | null): string[] {
  try { const v = JSON.parse(text ?? 'null')?.review_exclude_paths; return Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string') : []; } catch { return []; }
}
function headPatterns(i: ExcludeInput): string[] {
  if (!i.head) { try { return declared(fs.readFileSync(path.join(i.root, SHIP_POLICY_PATH), 'utf8')); } catch { return []; } }
  const r = git(i.root, ['show', `${i.head}:${SHIP_POLICY_PATH}`]);
  return r.ok ? declared(r.out) : [];
}

/** A pattern's literal directory prefix (`receipts/` for `receipts/**`), or '' when it starts with a glob. */
export function literalPrefix(pattern: string): string {
  const at = pattern.search(/[*?[]/);
  const head = at < 0 ? pattern : pattern.slice(0, at);
  return head.slice(0, head.lastIndexOf('/') + 1);
}

/** Executable image magic: ELF, Mach-O (thin, universal and 64-bit universal; 0xcafebabe is also a Java class), PE, WebAssembly and a script's #!. */
const NATIVE_MAGIC = [[0x7f, 0x45, 0x4c, 0x46], [0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf], [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe], [0xca, 0xfe, 0xba, 0xbe], [0xca, 0xfe, 0xba, 0xbf], [0x4d, 0x5a], [0x00, 0x61, 0x73, 0x6d], [0x23, 0x21]];

/**
 * The matched paths git calls binary by their bytes alone: `git diff --numstat` with attributes read from the empty tree, so
 * a branch's .gitattributes (`diff`, `-binary`, `text`) cannot make an executable image read as text and skip the
 * magic check. null when git cannot run it (a git without --attr-source); the caller then reads every matched file's bytes.
 */
function bytesBinary(i: ExcludeInput, patterns: readonly string[]): string[] | null {
  const empty = git(i.root, ['hash-object', '-t', 'tree', '--stdin'], '');
  if (!empty.ok) return null;
  const range = i.head ? [i.mergeBase, i.head] : [i.mergeBase];
  const r = git(i.root, [`--attr-source=${empty.out.trim()}`, 'diff', '--numstat', '-z', '--no-renames', ...range, '--', ...patterns.map(p => `:(top,glob)${p}`)]);
  return r.ok ? r.out.split('\0').filter(l => l.startsWith('-\t-\t')).map(l => l.slice(4)) : null;
}
const nativeImage = (b: Buffer) => NATIVE_MAGIC.some(m => m.every((x, k) => b[k] === x));

/**
 * The claimed paths (git calls them binary under the branch's attributes or under none: bytesBinary) whose bytes hold a NUL
 * in their first 8,000 (git's own test), read from the head blob, the file on a live tree, or the old blob for a deletion.
 * A branch's .gitattributes can make git call a text file binary; only real bytes make it binary content here. A binary file that starts with executable image magic also goes in `native`.
 * Blobs up to BLOB_BATCH_MAX_BYTES come through `git cat-file --batch` in groups of up to BLOB_BATCH_BYTES, so the git calls
 * follow the bytes and not the file count; a larger blob, or one a batch did not return, is read alone (its first 8,000 bytes).
 */
function binaryContent(i: ExcludeInput, files: ReadonlyMap<string, Matched>, claimed: ReadonlySet<string>, unread: Set<string>, native: Set<string>): Set<string> {
  const out = new Set<string>();
  const sniff = (p: string, b: Buffer) => { if (!b.includes(0)) return; out.add(p); if (nativeImage(b)) native.add(p); };
  const real = (sha: string) => /^[0-9a-f]{40,64}$/.test(sha) && !/^0+$/.test(sha);
  const bySha = new Map<string, string[]>();
  for (const p of claimed) {
    const m = files.get(p);
    if (!m) continue;
    if (!i.head && m.newMode !== '000000') {
      try { const fd = fs.openSync(path.join(i.root, p), 'r'); const buf = Buffer.alloc(8000); const n = fs.readSync(fd, buf, 0, 8000, 0); fs.closeSync(fd); sniff(p, buf.subarray(0, n)); } catch { unread.add(p); }
      continue;
    }
    const sha = real(m.newSha) ? m.newSha : real(m.oldSha) ? m.oldSha : '';
    if (sha) bySha.set(sha, [...(bySha.get(sha) ?? []), p]);
  }
  const heads = new Map<string, Buffer>();
  const sizes = bySha.size ? git(i.root, ['cat-file', '--batch-check=%(objectname) %(objectsize)'], [...bySha.keys()].join('\n') + '\n') : null;
  const small = (sizes?.ok ? sizes.out.split('\n') : []).map(l => l.split(' ')).filter(([s, n]) => bySha.has(s ?? '') && Number(n) <= BLOB_BATCH_MAX_BYTES).map(([s, n]) => [s!, Number(n)] as const);
  for (let k = 0; k < small.length;) {
    const group: string[] = [];
    let bytes = 0;
    while (k < small.length && (!group.length || bytes + small[k]![1] <= BLOB_BATCH_BYTES)) { group.push(small[k]![0]); bytes += small[k]![1]; k++; }
    const r = spawnSync('git', ['cat-file', '--batch'], { cwd: i.root, input: group.join('\n') + '\n', timeout: 120_000, maxBuffer: bytes + group.length * 200 });
    if (r.status !== 0) continue;
    let at = 0;
    for (const sha of group) {
      const nl = r.stdout.indexOf(10, at);
      const [name, type, size] = nl < 0 ? [] : r.stdout.subarray(at, nl).toString().split(' ');
      if (name !== sha || type !== 'blob' || size === undefined) break;
      heads.set(sha, Buffer.from(r.stdout.subarray(nl + 1, nl + 1 + Math.min(Number(size), 8000))));
      at = nl + 1 + Number(size) + 1;
    }
  }
  for (const [sha, paths] of bySha) {
    const batched = heads.get(sha);
    const r = batched ? null : spawnSync('git', ['cat-file', 'blob', sha], { cwd: i.root, timeout: 30_000, maxBuffer: 8000 });
    const read = !r || r.status === 0 || (r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS';
    const head = batched ?? (r?.stdout ?? Buffer.alloc(0)).subarray(0, 8000);
    for (const p of paths) if (!read) unread.add(p); else sniff(p, head);
  }
  return out;
}

/**
 * The added lines of matched files git calls binary only because of their attributes (the bytes hold no NUL): the
 * collector's added lines are empty for them, so the secret-line rule reads `git diff --text` instead, which no
 * .gitattributes, textconv or external diff driver changes. One git diff per KEEP_ARG_MAX_BYTES of literal pathspecs;
 * git prints one section per path in byte order, so a chunk whose sections do not line up with its sorted paths, or a
 * git failure, puts every path of that chunk in `unread`.
 */
function attributeBinaryLines(i: ExcludeInput, paths: readonly string[], unread: Set<string>): { added: Record<string, string[]>; removed: Record<string, string[]> } {
  const added: Record<string, string[]> = {}, removed: Record<string, string[]> = {};
  const range = i.head ? [i.mergeBase, i.head] : [i.mergeBase];
  for (const chunk of argChunks([...paths].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))))) {
    const sections: string[] = [];
    const r = gitDiffInParts(['-c', 'core.quotePath=false', 'diff', '--text', '--no-textconv', '--no-ext-diff', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '-U0', ...range, '--', ...chunk.map(literal)], { cwd: i.root, timeout: 120_000 }, part => { for (const s of part.split(/^(?=diff --git )/m)) if (s.startsWith('diff --git ')) sections.push(s); });
    if (!r.ok) sections.length = 0;
    const aligned = sections.length === chunk.length && chunk.every((p, k) => /["\\\x00-\x1f\x7f]/.test(p) || sections[k]!.startsWith(`diff --git a/${p} b/${p}\n`));
    if (!aligned) { for (const p of chunk) unread.add(p); continue; }
    chunk.forEach((p, k) => { let hunk = false; const ls = sections[k]!.split('\n').filter(l => (hunk ||= l.startsWith('@@')) && (l.startsWith('+') || l.startsWith('-'))); added[p] = ls.filter(l => l.startsWith('+')).map(l => l.slice(1)); removed[p] = ls.filter(l => l.startsWith('-')).map(l => l.slice(1)); });
  }
  return { added, removed };
}

/** The kind of content a path holds when the policy may exclude it, or null for code (tests included). */
export type ContentKind = 'binary' | 'data' | 'docs' | 'log' | 'declared' | 'vendored' | 'built';
/**
 * One range's input with the matched files a pattern names by their file name (its last segment, with no glob character): a
 * config name there is data; and the files a review_exclude_paths and a review_content_patterns pattern both match, which
 * the base policy declares content.
 */
type Scope = ExcludeInput & { named?: ReadonlySet<string>; declared?: ReadonlySet<string>; keptDeclared?: ReadonlySet<string>; vendored?: ReadonlySet<string>; built?: ReadonlySet<string>; builtProtected?: ReadonlySet<string> };
const config = (i: Scope, p: string) => isDataConfig(p) && !i.named?.has(p);
/** Source code by its name, in any letter case: a program extension, or a build or task file name. A declared file with one stays code. */
const SOURCE = /(?:\.(?:[cm]?[jt]sx?|py[iw]?|pyx|rb|erb|rake|sh|bash|zsh|fish|ksh|csh|ps1|psm1|psd1|bat|cmd|vbs|go|rs|dart|java|kt|kts|scala|sc|groovy|gradle|clj[sc]?|swift|m|mm|c|h|cc|cpp|cxx|hpp|hh|hxx|ino|cs|fs|fsx|vb|php|phtml|pl|pm|lua|r|jl|ex|exs|erl|hrl|hs|ml|mli|elm|zig|nim|v|sol|sql|vue|svelte|astro|html?|xhtml|css|scss|sass|less|wasm|wat|tf|hcl|nix|mk|cmake|bzl|star|awk|sed|asm|s|applescript|jsonnet|tmpl|ejs|hbs|jinja2?|j2|mdx)|(?:^|\/)(?:Makefile|GNUmakefile|Dockerfile|Containerfile|Rakefile|Gemfile|Brewfile|Justfile|Procfile|Vagrantfile|Jenkinsfile|Earthfile|Tiltfile|BUILD|WORKSPACE|CMakeLists\.txt|meson\.build)(?:\.[^/]*)?)$/i;
/** A declared file that is data: none of source, agent prose, config, a gate path or a .gstack/ or .github/ file, which stay code whatever the policy says. */
const declaredData = (i: Scope, p: string) => !!i.declared?.has(p) && !SOURCE.test(p) && !isAgentProse(p) && !config(i, p) && !isGatePath(p) && !/^\.(gstack|github)\//.test(p);
function contentKind(i: Scope, p: string, binary: ReadonlySet<string>): ContentKind | null {
  if (binary.has(p)) return 'binary';
  if (DATA_PATH.test(p) && !config(i, p)) return 'data';
  if (/\.log$/i.test(p)) return 'log';
  if (classifyPath(p, i.classRoot) === 'docs' && !SOURCE.test(p)) return 'docs';
  if (i.vendored?.has(p)) return 'vendored'; if (i.built?.has(p)) return 'built';
  return declaredData(i, p) ? 'declared' : null;
}

/**
 * The files at the head (the index on a live tree) and at the merge base that a review_exclude_paths pattern and a
 * review_content_patterns pattern both match, listed by git under the same `:(top,glob)` pathspecs; null when git cannot
 * list them. Whole trees, not only the range: a declared file the branch did not change is no consumer either.
 */
function declaredContent(i: ExcludeInput, patterns: readonly string[], content: readonly string[]): Set<string> | null {
  const out = new Set<string>();
  if (!content.length) return out;
  const empty = git(i.root, ['hash-object', '-t', 'tree', '--stdin'], '');
  if (!empty.ok) return null;
  const list = (rev: string, specs: readonly string[]) => {
    const r = git(i.root, [...(rev ? ['diff', '--name-only', '-z', '--no-renames', empty.out.trim(), rev] : ['ls-files', '-z']), '--', ...specs.map(p => `:(top,glob)${p}`)]);
    return r.ok ? new Set(r.out.split('\0').filter(Boolean)) : null;
  };
  for (const rev of [i.head ?? '', i.mergeBase]) {
    const matched = list(rev, patterns);
    const declared = list(rev, content);
    if (!matched || !declared) return null;
    for (const f of matched) if (declared.has(f)) out.add(f);
  }
  return out;
}

/**
 * The only extensions a binary file may be excludable content under: images, fonts, media, documents, compressed archives
 * and data blobs. Any other binary (source with a NUL, a native library or executable, a key store, a pickle, no
 * extension) is code; so is one that starts with executable image magic whatever its extension.
 */
const BINARY_CONTENT_EXT = /\.(?:png|jpe?g|gif|webp|bmp|ico|avif|tiff?|heic|heif|woff2?|ttf|otf|eot|mp3|mp4|m4a|wav|ogg|oga|ogv|webm|mov|avi|mkv|flac|aac|opus|pdf|docx|xlsx|pptx|odt|ods|odp|gz|tgz|zip|tar|bz2|xz|zst|7z|bin|dat|parquet|arrow|feather|avro|orc|npy|npz|h5|hdf5|sqlite3?|db|safetensors)$/i;

function pathReason(i: Scope, p: string, m: Matched, binary: ReadonlySet<string>, native: ReadonlySet<string>): KeptReason | null {
  if (/^\.(gstack|github)\//.test(p)) return 'policy-dir';
  const execMode = m.oldMode === '100755' || m.newMode === '100755', linkMode = [m.oldMode, m.newMode].some(x => x === '120000' || x === '160000'), shebang = i.executables ? i.executables.includes(p) : (TOKEN_PATH.test(p) && TOKEN_SOURCE.test(p) && tokenShebangAt(i.root, p, [i.head, i.mergeBase]));
  if (isGatePath(p) || secretPath(p, execMode || linkMode || shebang || (m.oldMode !== '000000' && !i.removed) || (m.newMode === '000000' && !(i.removed?.[p]?.length)) ? [] : [...(i.added[p] ?? []), ...(i.removed?.[p] ?? [])])) return 'gate-path';
  if (execMode || (!linkMode && shebang)) return 'executable';
  if (linkMode) return 'link';
  if (i.gateTagged?.has(p)) return 'gate-tagged'; if (i.builtProtected?.has(p)) return 'code';
  if (binary.has(p)) return (BINARY_CONTENT_EXT.test(p) || declaredData(i, p)) && !native.has(p) ? null : 'code';
  if (isAgentProse(p)) return 'agent-prose';
  if (config(i, p)) return 'config';
  if (contentKind(i, p, binary) === null) return 'code';
  if ((i.added[p] ?? []).some(l => secretValueLine(p, l))) return 'secret-line';
  return null;
}

/**
 * A file whose full-path reference keeps excluded content: a code or test file (not docs, data, a .log or binary) outside the
 * would-be-excluded set, or a declared file that stays in review (kept in this range, or an executable or link at `mode`). A
 * verified vendored file counts as the code it is, excluded or not, so the files it names keep the selection they had before.
 */
const consumer = (i: Scope, f: string, candidates: ReadonlySet<string>, mode?: string) => {
  if (f.startsWith('.gstack/tmp/')) return false;
  const kind = contentKind(i, f, new Set());
  if ((kind === 'vendored' || kind === 'built') && !declaredData(i, f)) return true;
  return !candidates.has(f) && (kind === null || (!!i.declared?.has(f) && (!!i.keptDeclared?.has(f) || mode === '100755' || mode === '120000')));
};

/** A test file by name: `*.test.*`, `*.spec.*`, `*_test.go`, `*_test.py` or `test_*.py`. */
const TEST_FILE = /\.(test|spec)\.[^/]+$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/;

/** The quoted strings that are array entries (innermost open bracket [), by opening-quote offset; a forward scan that skips strings and comments. */
function arrayEntries(body: string, hashComments: boolean): Map<number, string> {
  const out = new Map<number, string>();
  const open: string[] = [];
  for (let k = 0; k < body.length; k++) {
    const c = body[k]!;
    if ((c === '/' && body[k + 1] === '/') || (hashComments && c === '#')) { const e = body.indexOf('\n', k); if (e < 0) break; k = e; continue; }
    if (c === '/' && body[k + 1] === '*') { const e = body.indexOf('*/', k + 2); if (e < 0) break; k = e + 1; continue; }
    if (c === "'" || c === '"' || c === '`') {
      let e = k + 1;
      for (; e < body.length && body[e] !== c; e++) { if (body[e] === '\\') e++; else if (body[e] === '\n' && c !== '`') break; }
      if (open[open.length - 1] === '[') out.set(k, body.slice(k + 1, e));
      k = e;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') open.push(c);
    else if (c === ')' || c === ']' || c === '}') open.pop();
  }
  return out;
}
let lastEntries: { body: string; py: boolean; entries: Map<number, string> } | null = null;

/**
 * Whether a hit is the repo's own contract test for the exclusion pinning its pattern list and nothing more (GST-3512):
 * the path is itself one of the base policy's review_exclude_paths patterns, and the test file names
 * review_exclude_paths and holds the path only as whole quoted array entries ('p', "p" or `p`; the scan skips other
 * strings and comments). Such a test pins the list, so it keeps nothing. A path that is not a literal pattern (a hit or
 * near-miss example), a quoted call argument (readFileSync('p')), an object value, a plain constant, a joined or prefixed
 * path, or a mention in a comment still counts, and so does every non-test file.
 */
function contractExample(patterns: ReadonlySet<string>, s: string, file: string, body: string): boolean {
  if (!patterns.has(s) || !TEST_FILE.test(file) || !body.includes('review_exclude_paths')) return false;
  const py = file.endsWith('.py');
  if (lastEntries?.body !== body || lastEntries.py !== py) lastEntries = { body, py, entries: arrayEntries(body, py) };
  for (let at = body.indexOf(s); at >= 0; at = body.indexOf(s, at + 1)) if (lastEntries.entries.get(at - 1) !== s) return false;
  return true;
}

/**
 * An uncapped search for fixed strings at the head (or the working tree) and `revs`: string -> the consumer files
 * holding it; null when git could not list a tree, a consumer's name did not survive UTF-8 decoding, or git could not build
 * the scratch index or grep it (a timeout included). Each tree's file list is filtered to consumers first, so the data under
 * the patterns is never read (GST-1435: a whole-tree grep for 4,354 candidate paths through 30 MB of receipts ran 278 s), and
 * the consumers go into a scratch index that one git grep reads, so the git calls stay fixed however many files there are
 * (GST-1442: 363 chunked greps over a 192k-file tree ran 132 s). `git grep -l` lists the consumers holding any string's
 * token (fixedIndex: its extension or last segment, since git's -l also grew with the number of strings: 16,165 paths took 37 s on
 * harness-evals#616, GST-4003), and only those are read and searched here: git's -o grew with the number of strings (HARN-64: 2,140 candidate paths in one
 * 464 KB pins.sha256 ran past git's 120 s bound, so every candidate stayed in review). A consumer that is a hash or pin
 * manifest (every line a digest and a path, lib/review-risk.ts) names files without reading them, so it keeps none. On a live tree, an entry git reads from its blob
 * (skip-worktree or assume-unchanged) goes into a second index grepped with --cached, as git grep itself would read it.
 */
function grepFixed(i: Scope, strings: readonly string[], candidates: ReadonlySet<string>, revs: readonly string[], skip?: (s: string, file: string, body: string) => boolean): Map<string, Set<string>> | null {
  const found = new Map<string, Set<string>>();
  if (!strings.length) return found;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-exclude-'));
  try {
    const list = path.join(dir, 'patterns');
    const index = fixedIndex(strings);
    fs.writeFileSync(list, index.tokens.join('\n') + '\n');
    let n = 0;
    for (const at of [i.head ?? '', ...revs]) {
      const ls = git(i.root, at ? ['ls-tree', '-r', '-z', at] : ['ls-files', '-s', '-v', '-z']);
      if (!ls.ok) return null;
      const worktree: string[] = [];
      const cached: string[] = [];
      for (const entry of ls.out.split('\0')) {
        const tab = entry.indexOf('\t');
        const f = entry.slice(tab + 1);
        const meta = entry.slice(0, tab).split(' ');
        if (tab < 0 || !consumer(i, f, candidates, at ? meta[0] : meta[1])) continue;
        if (f.includes('\uFFFD')) return null;
        if (at) { if (meta[1] === 'blob') cached.push(`${meta[0]} ${meta[2]}\t${f}`); continue; }
        const [tag = '', mode, sha, stage] = meta;
        (tag === 'S' || tag !== tag.toUpperCase() ? cached : worktree).push(`${mode} ${sha} ${stage}\t${f}`);
      }
      for (const [entries, flags] of [[worktree, []], [cached, ['--cached']]] as const) {
        if (!entries.length) continue;
        const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, `index-${n++}`) };
        if (!git(i.root, ['update-index', '-z', '--index-info'], entries.join('\0') + '\0', env).ok) return null;
        const hits = git(i.root, ['grep', ...flags, '-I', '-F', '-l', '-z', '--no-color', '-f', list], undefined, env);
        if (hits.status !== 0 && hits.status !== 1) return null;
        const files = hits.out.split('\0').filter(Boolean);
        const scan = (file: string, body: string) => {
          if (hashManifest(body.split('\n'))) return;
          for (const s of index.holds(body)) if (!skip?.(s, file, body)) (found.get(s) ?? found.set(s, new Set()).get(s)!).add(file);
        };
        if (!flags.length) {
          for (const f of files) { let body: string; try { body = fs.readFileSync(path.join(i.root, f), 'utf8'); } catch { return null; } scan(f, body); }
          continue;
        }
        if (!files.length) continue;
        const shas = new Map(entries.map(e => [e.slice(e.indexOf('\t') + 1), e.slice(0, e.indexOf('\t')).split(' ')[1]!]));
        const want = files.map(f => shas.get(f));
        if (want.some(s => !s)) return null;
        const sized = git(i.root, ['cat-file', '--batch-check'], want.join('\n') + '\n');
        const sizes = sized.out.split('\n').slice(0, want.length).map(l => Number(l.split(' ')[2]));
        if (!sized.ok || sizes.length !== want.length || sizes.some(n => !Number.isInteger(n))) return null;
        for (let k = 0, end = 0; k < files.length; k = end) {
          let bytes = 0;
          for (end = k; end < files.length && (end === k || bytes + sizes[end]! <= BLOB_BATCH_BYTES); end++) bytes += sizes[end]!;
          const b = spawnSync('git', ['cat-file', '--batch'], { cwd: i.root, input: want.slice(k, end).join('\n') + '\n', timeout: 120_000, maxBuffer: bytes + (end - k) * 128 + 1024 });
          if (b.status !== 0 || !b.stdout) return null;
          let at = 0;
          for (const f of files.slice(k, end)) {
            const nl = b.stdout.indexOf(10, at);
            const size = Number(b.stdout.subarray(at, nl).toString().split(' ')[2]);
            if (nl < 0 || !Number.isInteger(size)) return null;
            scan(f, b.stdout.subarray(nl + 1, nl + 1 + size).toString('utf8'));
            at = nl + 2 + size;
          }
        }
      }
    }
    return found;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/**
 * The base policy's exclusion for one range. `none` when neither side declares a pattern (callers then print and change
 * nothing); `head-only` when only the head does (a notice, never applied); `fallback` when the base policy fails only on its
 * exclusion keys, which finish (lib/ship-policy.ts) then sets aside so every file is reviewed; `refused` when the base policy cannot be read or
 * does not validate, or git cannot list the matches; `active` otherwise. Named-by-code keeps a file only when a kept code
 * file names its full repository path (not the exclusion's own contract test pinning it as a pattern, contractExample) (never its basename: receipt trees reuse result.json thousands of times); a git grep
 * failure keeps every candidate (consumer-scan-unavailable), and so does an unknown gate scan (gate-scan-unavailable) or a
 * matched text file with changed lines the collector holds no added lines for (GST-1451: it is unread, so it fails closed).
 */
export function reviewExclude(i: ExcludeInput): Exclusion {
  const load = loadPolicyAt(i.root, i.baseSha, i.ref);
  if (isUnavailable(load)) return { state: 'refused', code: 'POLICY_SOURCE_UNAVAILABLE', lines: [policyUnavailableLine(i.context, load.base, load.detail)] };
  const source = `${i.ref}@${i.baseSha.slice(0, 12)}`;
  const base = i.ref.replace(/^origin\//, '');
  if (load.errors.length) {
    return { state: 'refused', code: 'POLICY_INVALID', lines: load.errors.map(e => `${i.context}: the base policy ${source}:${SHIP_POLICY_PATH} does not validate, so its review_exclude_paths cannot be read (${e.path || SHIP_POLICY_PATH}: ${e.message}); fix: run ` + '`' + `gstack-ship-policy validate --policy-from base --base ${shellArg(base)}` + '`' + ` and fix the file on ${base} with its own PR; nothing was planned (${e.code})`) };
  }
  if (load.setAside) return { state: 'fallback', source, errors: load.setAside.map(e => `${e.path}: ${e.message}`) };
  const patterns = load.policy.review_exclude_paths;
  const patternSet = new Set(patterns);
  const example = (s: string, f: string, body: string) => contractExample(patternSet, s, f, body);
  if (!patterns.length) { const head = headPatterns(i); return head.length ? { state: 'head-only', patterns: head, source } : { state: 'none' }; }
  const sel = select(i, patterns);
  if ('error' in sel) return { state: 'refused', code: 'REVIEW_DIFF_UNREADABLE', lines: [`${i.context}: git could not list the files review_exclude_paths matches (${sel.error}); fix: git fetch origin ${shellArg(base)}, then rerun once; nothing was planned (REVIEW_DIFF_UNREADABLE)`] };
  const declared = declaredContent(i, patterns, load.policy.review_content_patterns);
  if (!declared) return { state: 'refused', code: 'REVIEW_DIFF_UNREADABLE', lines: [`${i.context}: git could not list the files review_content_patterns matches; fix: git fetch origin ${shellArg(base)}, then rerun once; nothing was planned (REVIEW_DIFF_UNREADABLE)`] };
  const unread = new Set<string>();
  const native = new Set<string>();
  const claimed = i.perPath.filter(e => e.binary && sel.files.has(e.path)).map(e => e.path);
  const binary = binaryContent(i, sel.files, new Set([...claimed, ...(bytesBinary(i, patterns) ?? sel.files.keys())]), unread, native);
  const vpol = vendoredPolicy(load.policy);
  const hiddenManifest = vpol?.manifests.find(m => sel.files.has(m));
  const vsel = hiddenManifest ? { error: `${hiddenManifest} matches review_exclude_paths, so readers would not see its pins` } : vpol ? vendoredSelection({ root: i.root, policy: vpol, head: i.head, mergeBase: i.mergeBase, changed: new Set(sel.files.keys()), fetch: !!i.vendoredFetch, cacheRoot: vendoredCacheRoot(resolveStateRoot()) }) : undefined;
  const vendored = vsel && !('error' in vsel) ? new Set(vsel.verified) : undefined;
  const bpol = builtPolicy(load.policy), bsel = bpol ? builtSelection({ root: i.root, policy: bpol, patterns, head: i.head, mergeBase: i.mergeBase, changed: new Set(sel.files.keys()), exec: !!i.builtExec, cacheRoot: builtCacheRoot(resolveStateRoot()) }) : undefined;
  if (bsel && 'busy' in bsel && bsel.busy) return { state: 'refused', code: 'REVIEW_DIFF_UNREADABLE', lines: [`${i.context}: ${bsel.error}; nothing was planned (REVIEW_DIFF_UNREADABLE)`] };
  const built = bsel && !('error' in bsel) ? new Set(bsel.verified) : undefined, builtProtected = bpol ? builtProtectedPaths(bpol, sel.files.keys(), built ?? new Set()) : undefined, fileName = (s: string) => s.slice(s.lastIndexOf('/') + 1);
  const x: Scope = { ...i, declared, vendored, built, builtProtected, named: new Set(patterns.flatMap(q => /[*?[\\]/.test(fileName(q)) ? [] : (sel.byPattern.get(q) ?? []).filter(f => fileName(f) === fileName(q)))) };
  const attr = attributeBinaryLines(i, claimed.filter(p => !binary.has(p) && !unread.has(p)), unread);
  const text = { ...x, added: { ...i.added, ...attr.added }, removed: i.removed ? { ...i.removed, ...attr.removed } : undefined };
  const collected = new Map(i.perPath.map(e => [e.path, e]));
  const unseen = (p: string) => { const e = collected.get(p); return !e || (!e.binary && e.lines > 0 && !(p in text.added)); };
  const reasons = new Map<string, KeptReason | null>();
  for (const [p, m] of sel.files) reasons.set(p, unread.has(p) ? 'consumer-scan-unavailable' : pathReason(text, p, m, binary, native) ?? (unseen(p) ? 'consumer-scan-unavailable' : null));
  const candidates = new Set([...reasons].filter(([, r]) => r === null).map(([p]) => p));
  const secretOnly = [...reasons].filter(([p, r]) => r === 'secret-line' && !p.includes('\n')).map(([p]) => p);
  const tagOnly = [...reasons].filter(([p, r]) => r === 'gate-tagged' && !p.includes('\n') && (GATE_DATA.test(p) || (/\.json$/i.test(p) && RESULTS_TREE.test(p)) || !!vendored?.has(p))
    && !binary.has(p) && !unseen(p) && pathReason({ ...text, gateTagged: null }, p, sel.files.get(p)!, binary, native) === null).map(([p]) => p);
  const renamed = tagOnly.length ? renamedPaths(i) : null;
  const floorCtx = { project: parseGateIntegrityBlock(readClaudeMd(i.root)), specIsTestPath: true };
  const gateData = renamed ? tagOnly.filter(p => !renamed.has(p) && gateFloor(p, floorCtx) === null && singleLineTags(p, text.added[p] ?? [])) : [];
  const y: Scope = { ...x, keptDeclared: new Set([...reasons].filter(([p, r]) => r !== null && declared.has(p)).map(([p]) => p)) };
  const named = grepFixed(y, [...candidates, ...secretOnly].filter(p => !p.includes('\n')), new Set([...candidates, ...secretOnly]), [i.mergeBase], example);
  const gateNamed = gateData.length ? grepFixed(y, gateData, new Set([...candidates, ...secretOnly]), [i.mergeBase], example) : new Map<string, Set<string>>();
  for (const p of candidates) {
    if (i.gateTagged === null) reasons.set(p, 'gate-scan-unavailable');
    else if (named === null || p.includes('\n')) reasons.set(p, 'consumer-scan-unavailable');
    else if (named.has(p) && !built?.has(p)) reasons.set(p, 'named-by-code');
  }
  const secretExcerptable = new Set(i.gateTagged === null || named === null ? [] : secretOnly.filter(p => !named.has(p)));
  const excerptable = new Set(i.gateTagged === null || named === null || gateNamed === null ? [...secretExcerptable] : [...secretExcerptable, ...gateData.filter(p => !gateNamed.has(p))]);
  const applied: string[] = [];
  const keep = new Set<string>();
  for (const p of patterns) {
    const hit = sel.byPattern.get(p) ?? [];
    if (!hit.some(f => reasons.get(f) === null)) continue;
    const kept = hit.filter(f => reasons.get(f) !== null);
    const bytes = argBytes([...new Set([...keep, ...kept])].filter(f => !secretExcerptable.has(f)));
    if (bytes > KEEP_ARG_MAX_BYTES) {
      const why = new Map<string, number>();
      for (const f of kept) why.set(reasons.get(f)!, (why.get(reasons.get(f)!) ?? 0) + 1);
      const top = [...why].sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r}:${n}`).join(',');
      const unverified = vsel && !('error' in vsel) ? vsel.failed.filter(e => kept.includes(e.path)).length : 0;
      const vfix = vsel && 'error' in vsel ? `the vendored check could not run (${vsel.error}), so no matched file counts as vendored; run gstack-vendored-verify --base ${base} and fix what it names, then rerun once; `
        : unverified ? `${unverified} of them are manifest entries that do not count as vendored (they did not verify, or the merge base has them as our own code); run gstack-vendored-verify --base ${base} and fix what it names, then rerun once; ` : '';
      return { state: 'refused', code: 'REVIEW_EXCLUDE_KEEP_TOO_LARGE', lines: [`${i.context}: review_exclude_paths pattern ${p} on ${source} keeps ${kept.length} matched files in review (${top}), and the command readers run to read them would need ${bytes} argument bytes (more than ${KEEP_ARG_MAX_BYTES}), so the pattern cannot be applied and is not dropped either; fix: ${vfix}when those files are published data, add a review_content_patterns entry for them beside the pattern on ${base} as its own PR (docs/ship-policy.md#review-content-patterns), else narrow the pattern or split the PR; nothing was planned (REVIEW_EXCLUDE_KEEP_TOO_LARGE)`] };
    }
    applied.push(p);
    for (const f of kept) keep.add(f);
  }
  const excluded = new Set(applied.flatMap(p => (sel.byPattern.get(p) ?? []).filter(f => reasons.get(f) === null)));
  const excerpt = [...excerptable].filter(p => keep.has(p)).sort();
  const keptList = [...reasons].filter(([, r]) => r !== null).map(([p, r]) => ({ path: p, reason: r! })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const sortedExcluded = [...excluded].sort();
  const content: Record<ContentKind, number> = { binary: 0, data: 0, docs: 0, log: 0, declared: 0, vendored: 0, built: 0 };
  for (const p of sortedExcluded) content[contentKind(x, p, binary)!]++;
  const prefixes = [...new Set(applied.map(literalPrefix).filter(Boolean))], refs = grepFixed(y, prefixes, excluded, []) ?? new Map<string, Set<string>>(), patterns_sha256 = sha256(JSON.stringify(patterns));
  const list_sha256 = sha256(JSON.stringify({ applied, excluded: sortedExcluded, kept: keptList.map(k => [k.path, k.reason]), ...(vendored?.size ? { vendored: (vsel as VendoredSelection).digest } : {}), ...(built?.size ? { built: (bsel as BuiltSelection).digest } : {}) }));
  const record: ExcludeRecord = {
    source, patterns: [...patterns], applied, unmatched: patterns.filter(p => !(sel.byPattern.get(p) ?? []).length),
    excluded: excluded.size, excluded_bytes: excludedBytes(i, sortedExcluded, sel.files), kept: keptList.length,
    gate_tagged: keptList.filter(k => k.reason === 'gate-tagged').map(k => k.path), patterns_sha256, list_sha256, digest: sha256(`${patterns_sha256}\n${list_sha256}`),
    ...(content.vendored ? { vendored: content.vendored } : {}), ...(content.built ? { built: content.built } : {}),
  };
  return {
    state: 'active', record, excluded, specs: applied.map(p => `:(top,exclude,glob)${p}`), keep: [...keep].sort().map(literal), excerpt: excerpt.map(literal), kept: keptList, content,
    references: prefixes.filter(p => refs.has(p)).map(p => ({ prefix: p, files: [...refs.get(p)!].sort() })), ...(vsel ? { vendored: vsel } : {}), ...(bsel ? { built: bsel } : {}),
  };
}

/** The head-side size of the excluded files: blob sizes at the head commit, file sizes on a live tree; a deletion counts 0. */
function excludedBytes(i: ExcludeInput, excluded: readonly string[], files: ReadonlyMap<string, Matched>): number {
  if (!i.head) return excluded.reduce((n, p) => { try { return n + fs.statSync(path.join(i.root, p)).size; } catch { return n; } }, 0);
  const shas = excluded.map(p => files.get(p)?.newSha ?? '').filter(s => /^[0-9a-f]{40,64}$/.test(s) && !/^0+$/.test(s));
  if (!shas.length) return 0;
  const r = git(i.root, ['cat-file', '--batch-check=%(objectsize)'], shas.join('\n') + '\n');
  return r.out.split('\n').reduce((n, l) => n + (Number(l) || 0), 0);
}

/** The loud line for a base policy whose exclusion keys were set aside: what failed, that every file is reviewed, and the fix. */
export function fallbackLine(x: Extract<Exclusion, { state: 'fallback' }>, base: string): string {
  return `REVIEW_EXCLUDE: fallback (WARNING: the base policy ${x.source} does not validate: ${x.errors.join('; ')}; its review_exclude_paths and review_content_patterns are set aside and every file is reviewed, as with no exclusion; every other key applies as committed; fix: correct the list on ${base} with its own PR, which this plan reviews in full; docs/ship-policy.md#review-exclude-paths)`;
}

/** The plan's lines for an exclusion: none prints nothing, so a repository without the key plans byte for byte as before. */
export function excludeLines(x: Exclusion, base: string): string[] {
  if (x.state === 'none' || x.state === 'refused') return [];
  if (x.state === 'head-only') return [`REVIEW_EXCLUDE: none (head sets review_exclude_paths; it applies after it lands on ${base}) patterns=${x.patterns.length} source=${x.source}`];
  if (x.state === 'fallback') return [fallbackLine(x, base)];
  const r = x.record;
  const out = [`REVIEW_EXCLUDE: patterns=${r.applied.length}/${r.patterns.length} excluded=${r.excluded} bytes=${r.excluded_bytes} kept=${r.kept} content=${Object.entries(x.content).filter(([, n]) => n).map(([k, n]) => `${k}:${n}`).join(',') || 'none'} source=${r.source} digest=${r.digest}${r.unmatched.length ? ` unmatched=${r.unmatched.join(',')}` : ''}`];
  const v = x.vendored;
  if (v && 'error' in v) out.push(`REVIEW_VENDORED: unavailable (${v.error}); no vendored file is treated as verified; fix: gstack-vendored-verify --base ${base} (docs/vendored-code.md)`);
  else if (v) {
    out.push(`REVIEW_VENDORED: verified=${v.verified.length} unverified=${v.failed.length} pins=${v.pins.length} digest=${v.digest}`);
    for (const p of v.pins) out.push(`REVIEW_VENDORED_PIN: ${p.upstream}@${p.commit.slice(0, 12)} reachable_from=${p.reachable_from ?? 'none'} files=${p.files} verified=${p.verified}`);
    for (const f of v.failed.slice(0, 20)) out.push(`REVIEW_VENDORED_KEPT: ${f.verdict} ${f.path}${f.detail ? ` (${f.detail})` : ''}`);
    if (v.failed.length > 20) out.push(`REVIEW_VENDORED_KEPT: +${v.failed.length - 20} more (gstack-vendored-verify --base ${base} --json lists every one)`);
  }
  out.push(...builtExcludeLines(x.built, base));
  for (const k of x.kept.slice(0, 20)) out.push(`REVIEW_EXCLUDE_KEPT: ${k.reason} ${k.path}`);
  if (x.kept.length > 20) out.push(`REVIEW_EXCLUDE_KEPT: +${x.kept.length - 20} more (gstack-review-plan --json lists every kept file)`);
  const gated = x.excerpt.filter(s => x.kept.some(k => k.reason === 'gate-tagged' && literal(k.path) === s)).length;
  if (x.excerpt.length) out.push(`REVIEW_EXCLUDE_EXCERPT: ${x.excerpt.length} kept files hold no keep reason but a secret line${gated ? ` or gate tags on data lines (${gated} gate-tagged)` : ''}; gstack-review-dispatch pass gives readers their matched lines in context, not the whole files, and DIFF_KEEP leaves them out`);
  for (const ref of x.references) out.push(`REVIEW_EXCLUDE_REFERENCE: ${ref.prefix} is named by ${ref.files.slice(0, 3).join(', ')}${ref.files.length > 3 ? ` (+${ref.files.length - 3} more)` : ''}; the files stay excluded, so readers see that code without the files it reads (REVIEW_EXCLUDE_REFERENCE)`);
  return out;
}

/** The one line every brief gets under an active exclusion; it names the selection digest the receipt binds (verify's REVIEW_EXCLUDE_RECORD). */
export function disclosureLine(r: Pick<ExcludeRecord, 'source' | 'excluded' | 'excluded_bytes' | 'applied' | 'kept' | 'digest' | 'vendored' | 'built'>): string {
  return `Excluded by base policy ${r.source} (selection ${r.digest}): ${r.excluded} files, ${r.excluded_bytes} bytes on this branch matching ${r.applied.join(' ') || 'no applied pattern'}. They are not in your diff; do not report on their absence. Kept despite a match: ${r.kept} files (listed in the plan).${r.vendored ? ` ${r.vendored} of the excluded files are vendored upstream files gstack verified byte for byte against the pins the base allowlists, each one new on this branch or already vendored at the merge base; the plan's REVIEW_VENDORED_PIN lines name the pins.` : ''}${builtDisclosure(r.built)}`;
}
/** The selection digest a disclosure line names, or undefined. */
export const disclosureDigest = (line: string | undefined) => line?.match(/^Excluded by base policy \S+ \(selection ([0-9a-f]{64})\)/)?.[1];

export function parseTail(tail: string | undefined): string[] {
  const out: string[] = [];
  const re = /'((?:[^']|'\\'')*)'|(\S+)/g;
  for (let m = re.exec(tail ?? ''); m; m = re.exec(tail ?? '')) out.push(m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2]!);
  return out;
}

export type ReaderDiff =
  | { ok: true; text: string; bytes: number; byDir: Array<[string, number]>; byFile: Array<[string, number]>; excerpt?: string; whole?: string[]; units?: DiffUnit[] }
  | { ok: false; reason: 'timeout' | 'git-exit'; exit: number | null; stderr: string; timeoutMs: number };

/** The excerpt of one `git diff --text` over the excerpt files; any throw sends every file whole (fail closed). */
function excerptOf(out: string, specs: readonly string[]): { text: string; whole: string[]; wholeText: string; files: Array<{ path: string; text: string }> } {
  const paths = specs.map(s => s.replace(/^:\(top,literal\)/, ''));
  try {
    if (specs.some(s => !s.startsWith(':(top,literal)'))) throw new Error('an excerpt item is not a literal pathspec');
    const x = secretExcerpt(out, paths, secretValueSpans);
    return { text: x.text, files: x.files, whole: x.whole.map(literal), wholeText: x.wholeText };
  } catch { return { text: '', files: [], whole: [...specs], wholeText: out }; }
}

/**
 * One reader's selection read once: `git diff <base> [-- pathspecs]`, then the kept-file command, with its bytes per top
 * directory. The kept and excerpt files are read in git calls of at most KEEP_ARG_MAX_BYTES of pathspecs each, so however many
 * there are no command passes Windows' limit. `excerpt` files (ActiveExclusion.excerpt) are read with `git diff --text` and count as their secret-line
 * excerpt, appended to `text` and returned as `excerpt`; a file the excerpt could not be built for counts whole, its
 * section joins `text` and its item is listed in `whole` for the caller's keep command.
 */
export function readSelection(root: string, diffBase: string, pathspecs: readonly string[], keep: readonly string[] = [], excerpt: readonly string[] = [], timeoutMs = REVIEW_DIFF_TIMEOUT_MS, head?: string): ReaderDiff {
  if (typeof diffBase !== 'string' || !diffBase || diffBase.startsWith('-') || diffBase.startsWith('+') || diffBase.startsWith('=') || diffBase.includes(':') || diffBase.includes('..') || diffBase.includes('@') || /[~^]/.test(diffBase) || /[\s\u0000-\u001f\u007f-\u009f]/.test(diffBase)) return { ok: false, reason: 'git-exit', exit: null, stderr: 'unusable diff base', timeoutMs };
  let text = '';
  let raw = '';
  let full = false;
  const size = (s: string) => Buffer.byteLength(shellQuote(s)) + 1;
  const textFlags = ['--text', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'];
  const reads: Array<[readonly string[], string[]]> = [[pathspecs, []], ...argChunks(keep, size).map(c => [c, []] as [readonly string[], string[]]),
    ...argChunks(excerpt, size).map(c => [c, textFlags] as [readonly string[], string[]])];
  for (const [specs, flags] of reads) {
    const tail = specs.length ? (specs[0] === '--' ? specs : ['--', ...specs]) : [];
    const r = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', ...flags, diffBase, ...(head ? [head] : []), ...tail], { cwd: root, encoding: 'utf8', timeout: timeoutMs, maxBuffer: MAX_BUFFER });
    const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOBUFS') { text += raw + (r.stdout ?? ''); full = true; break; }
    if (code === 'ETIMEDOUT' || (r.signal && r.status === null)) return { ok: false, reason: 'timeout', exit: null, stderr: r.stderr ?? '', timeoutMs };
    if (r.status !== 0) return { ok: false, reason: 'git-exit', exit: r.status, stderr: r.stderr ?? '', timeoutMs };
    if (flags.length) raw += r.stdout; else text += r.stdout;
  }
  const ex = excerpt.length && !full ? excerptOf(raw, excerpt) : undefined;
  if (ex) text += ex.wholeText;
  const byDir = new Map<string, number>();
  const byFile = new Map<string, number>();
  const add = (file: string, bytes: number) => { const dir = file.includes('/') ? file.split('/')[0]! : '(root)'; byDir.set(dir, (byDir.get(dir) ?? 0) + bytes); byFile.set(file, (byFile.get(file) ?? 0) + bytes); };
  const starts = [...text.matchAll(/^diff --git (.*)$/gm)];
  starts.forEach((m, k) => add(splitDiffGitLine(m[1]!)[1], Buffer.byteLength(text.slice(m.index!, k + 1 < starts.length ? starts[k + 1]!.index! : text.length))));
  for (const f of ex?.files ?? []) add(f.path, Buffer.byteLength(f.text));
  const all = ex?.text ? `${text}${text && !text.endsWith('\n') ? '\n' : ''}${ex.text}` : text;
  const bytes = Buffer.byteLength(all);
  const units = bytes > REVIEW_DIFF_MAX_BYTES ? [...starts.map((m, k) => sectionUnit(text.slice(m.index!, k + 1 < starts.length ? starts[k + 1]!.index! : text.length), m[1]!)), ...(ex?.files ?? []).map(f => ({ paths: [f.path], bytes: Buffer.byteLength(f.text) }))] : undefined;
  return { ok: true, text: all, bytes, byDir: [...byDir].sort((a, b) => b[1] - a[1]), byFile: [...byFile].sort((a, b) => b[1] - a[1]), ...(ex ? { excerpt: ex.text, whole: ex.whole } : {}), ...(units ? { units } : {}) };
}

/** One `diff --git` section of an over-ceiling selection (lib/review-slices.ts): the paths it shows (both sides of a rename) and its bytes. */
export interface DiffUnit { paths: string[]; bytes: number }
function sectionUnit(section: string, header: string): DiffUnit {
  const head = section.slice(0, (/^(?:--- |@@ |Binary files )/m.exec(section)?.index) ?? section.length);
  const from = /^rename from (.*)$/m.exec(head)?.[1], to = /^rename to (.*)$/m.exec(head)?.[1];
  const [a, b] = from !== undefined && to !== undefined ? [unquoteGitPath(from), unquoteGitPath(to)] : splitDiffGitLine(header);
  return { paths: a === b ? [a] : [a, b], bytes: Buffer.byteLength(section) };
}

/** Credential-bearing remote URLs and scp-style remotes out of git's stderr. */
export const redact = (s: string) => s.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, '<url>').replace(/\b[\w.-]+@[\w.-]+:[^\s'"]+/g, '<url>');

/** Where the over-ceiling selection's policy stands: decides the fix the line prints. */
export interface CeilingContext { state: 'none' | 'head-only' | 'active'; base: string; source: string; floor?: string | null; headPatterns?: string[]; record?: Pick<ExcludeRecord, 'patterns' | 'excluded'> }

/** The policy hunk to land, as JSON a person can paste: the patterns, and a floor at least this key's version. */
function policyJson(patterns: readonly string[], floor?: string | null): string {
  const min = floor && parseVersion(floor) && cmpVersion(parseVersion(floor)!, parseVersion(REVIEW_EXCLUDE_KEY_VERSION)!) > 0 ? floor : REVIEW_EXCLUDE_KEY_VERSION;
  return JSON.stringify({ review_exclude_paths: patterns, min_gstack_version: min });
}

/** By path alone, whether review_exclude_paths could exclude a file: content (data, logs, docs, binary assets), never code or tests. */
const excludableByPath = (p: string) => !SOURCE.test(p) && (DATA_PATH.test(p) || /\.log$/i.test(p) || BINARY_CONTENT_EXT.test(p) || classifyPath(p) === 'docs');

/**
 * Folders to suggest: the top directories holding the most data, log and binary bytes the policy could exclude (whole folders
 * when only folder sizes are known), until what is left would fit; none when they cannot get the reader under the ceiling
 * (#4369). Docs never count and docs/ is never suggested: a results report is what the reviewer is there to read (GST-4003).
 */
function suggest(d: { bytes: number; byDir: ReadonlyArray<[string, number]>; byFile?: ReadonlyArray<[string, number]> }): string[] {
  let byDir = d.byDir;
  if (d.byFile?.length) {
    const excludable = new Map<string, number>();
    for (const [file, n] of d.byFile) {
      if (!excludableByPath(file) || classifyPath(file) === 'docs') continue;
      const dir = file.includes('/') ? file.split('/')[0]! : '(root)';
      excludable.set(dir, (excludable.get(dir) ?? 0) + n);
    }
    byDir = [...excludable].sort((a, b) => b[1] - a[1]);
  }
  const out: string[] = [];
  let left = d.bytes;
  for (const [dir, n] of byDir) {
    if (left <= REVIEW_DIFF_MAX_BYTES || out.length >= 3) break;
    if (dir === '(root)' || dir === 'docs') continue;
    out.push(`${dir}/**`);
    left -= n;
  }
  return left <= REVIEW_DIFF_MAX_BYTES ? out : [];
}

/** The REVIEW_DIFF_TOO_LARGE line and object: the reader's bytes, the largest folders and files, and a fix chosen by where the policy stands. */
export function tooLargeLine(context: string, reader: string, d: { bytes: number; byDir: ReadonlyArray<[string, number]>; byFile?: ReadonlyArray<[string, number]> }, c: CeilingContext, slices?: SliceNote): { line: string; json: Record<string, unknown> } {
  const named = (name: string) => (/[\x00-\x1f\x7f]/.test(name) ? JSON.stringify(name) : name);
  const top = d.byDir.slice(0, 5).map(([dir, n]) => `${named(dir)}:${n}`).join(',') || 'none';
  const largest = (d.byFile ?? []).slice(0, 5);
  const split = largest.length ? `split the PR (largest files: ${largest.map(([f, n]) => `${named(f)} (${n} bytes)`).join(', ')})` : 'split the PR';
  const land = (patterns: readonly string[]) => excludeListTooLarge(patterns) ? `the base policy cannot take these folders as well: with them its review_exclude_paths fails validation (${excludeListTooLarge(patterns)}), so ask the repo owner to merge its patterns under fewer shared folder globs on ${c.base} as its own PR, or ${split}`
    : `ask the repo owner to land ${policyJson(patterns, c.floor)} in ${SHIP_POLICY_PATH} on ${c.base} as its own PR (docs/ship-policy.md#review-exclude-paths), then bring ${c.base} into this branch and rerun once; if it is still over, ${split}`;
  const dirs = suggest(d);
  const fresh = dirs.filter(p => !c.record?.patterns.includes(p));
  const fix = c.state === 'head-only' ? `this branch declares review_exclude_paths, but only the copy on ${c.base} applies: ${land(c.headPatterns ?? [])}`
    : c.state === 'active' ? `still over after excluding ${c.record?.excluded ?? 0} files; ${fresh.length ? land([...(c.record?.patterns ?? []), ...fresh]) : split}`
    : dirs.length ? land(dirs) : split;
  const files = largest.length ? ` files=${largest.map(([f, n]) => `${/[\s,:"]/.test(f) ? JSON.stringify(f) : f}:${n}`).join(',')}` : '';
  const said = slices ? slices.fix ?? `${slices.lead}: ${fix}` : fix;
  const line = `${context}: the reader's diff is over the review ceiling (reader=${reader} bytes=${d.bytes} max=${REVIEW_DIFF_MAX_BYTES} top=${top}${files} policy=${c.source}${slices ? ` slices=${slices.field}` : ''}); fix: ${said}; nothing was written (REVIEW_DIFF_TOO_LARGE)`;
  return { line, json: { code: 'REVIEW_DIFF_TOO_LARGE', reader, bytes: d.bytes, max: REVIEW_DIFF_MAX_BYTES, top: d.byDir.slice(0, 5).map(([dir, bytes]) => ({ dir, bytes })), files: largest.map(([file, bytes]) => ({ file, bytes })), policy: c.source, state: c.state, fix: said, ...(slices ? { slices: slices.field } : {}), side_effects: 'none' } };
}

/** Why an over-ceiling reader was not split into slices (lib/review-slices.ts): the line's `slices=` field, and the sentence that leads its fix, or a fix of its own. */
export interface SliceNote { field: string; lead?: string; fix?: string
}

/** The REVIEW_DIFF_UNREADABLE line: timeout or git exit, the timeout, the base, a redacted first stderr line, and the whole (redacted) stderr written under `logDir`. */
export function unreadableLine(context: string, reader: string, d: Extract<ReaderDiff, { ok: false }>, diffBase: string, base: string, logDir: string): string {
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const log = path.join(logDir, `diff-${reader.replace(/[^a-zA-Z0-9._-]/g, '_')}.stderr`);
  fs.writeFileSync(log, redact(d.stderr), { mode: 0o600 });
  const first = redact(d.stderr.split('\n').find(l => l.trim()) ?? '').trim().slice(0, 200);
  const fix = d.reason === 'timeout' ? `rerun once unchanged; if it times out again, split the PR or exclude its largest data folders on ${base}`
    : d.exit === 128 ? `git fetch origin ${shellArg(base)}, then rerun once` : 'stop and ask a person: git failed in a way a rerun does not repair';
  return `${context}: git could not read the reader's diff (reader=${reader} reason=${d.reason} exit=${d.exit ?? 'none'} timeout_ms=${d.timeoutMs} base=${diffBase.slice(0, 12)} stderr=${JSON.stringify(first)} log=${log}); fix: ${fix}; nothing else was written (REVIEW_DIFF_UNREADABLE)`;
}

/** The plan's review_exclude object (gstack-review-plan --json), or null for a repository without the key. */
export type PlanExclude = { state: string; patterns?: string[]; excluded?: number } | null;

/**
 * Where <base>'s policy stands for a REVIEW_DIFF_TOO_LARGE fix: the source commit, its min_gstack_version, and the exclusion
 * state, from `known` (the plan's review_exclude, null when it had none) or, when the caller has no plan, a fresh live run.
 */
export function ceilingContext(root: string, base: string, known?: PlanExclude): CeilingContext {
  const b = base.replace(/^origin\//, '');
  const ref = git(root, ['rev-parse', '--verify', '-q', `origin/${b}^{commit}`]).ok ? `origin/${b}` : b;
  const sha = git(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).out.trim();
  const load = sha ? loadPolicyAt(root, sha, ref) : null;
  const read = load && !isUnavailable(load) ? load : null;
  const source = sha ? `${ref}@${sha.slice(0, 12)}${read && !read.present ? ` (no ${SHIP_POLICY_PATH})` : ''}` : ref;
  let x = known;
  if (x === undefined) {
    const c = sha ? collectLive(root, b, { deferExcludedDeletes: true }) : null;
    const live = c?.mergeBase ? reviewExclude({ root, baseSha: sha, ref, mergeBase: c.mergeBase, perPath: c.perPath, added: c.added, removed: c.removed, executables: c.executables, classRoot: root, context: 'ceiling' }) : { state: 'none' as const };
    x = live.state === 'active' ? { state: 'active', ...live.record } : live.state === 'head-only' ? live : null;
  }
  const floor = read?.policy.min_gstack_version ?? null;
  if (!x) return { state: 'none', base: b, source, floor };
  if (x.state === 'head-only') return { state: 'head-only', base: b, source, floor, headPatterns: x.patterns ?? [] };
  if (x.state !== 'active') return { state: 'none', base: b, source, floor };
  return { state: 'active', base: b, source, floor, record: { patterns: x.patterns ?? [], excluded: x.excluded ?? 0 } };
}
