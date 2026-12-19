/**
 * The branch's patch against its base, as the receipt carry and Step 11.5 compare it (docs/ship-policy.md#receipt-carry).
 * patchId hashes one diff with `git patch-id --verbatim`, which ignores the hunk line numbers a base merge shifts; the
 * product patch-id leaves out tests and release metadata (productSpec). baseMergeOnly (GST-3308, harness-evals#515) says
 * whether HEAD holds only clean merges of the base on top of a reviewed commit with the branch's own patch unchanged, the
 * head R51 counts as already reviewed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from './spawn-sync';
import { isRegistryUnavailable, loadRegistryFromBase } from './regen';
import { gitPath } from './git-path';
import { readPregateFile } from './pregate/index';
import { isAuthoritativeForChannel } from './lab-provenance';
import { isUnavailable, loadPolicyFromBase, matchesAny, type ShipPolicy } from './ship-policy';
import { stampOnlyLine, type BranchSide } from './stamp-only';
import { CARRY_METADATA_GLOBS, CARRY_TEST_GLOBS, classifyCarryPath, landedStackParent } from './ship-receipt';
import { classifyPath, isAgentProse, isGatePath } from './review-depth';
import { AGENT_SKILL_PROMPT_PATH, DOC_SECRET_LINE, PAID_MONEY_LINE, SECRET_LINE, TOKEN_SECRET_LINE, usdMoney } from './review-risk';
import { parseFragment } from './changelog-fragments';
import { scan } from './redact-engine';

function git(args: string[], cwd?: string): string | undefined {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 256 * 1024 * 1024 });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

/**
 * One diff's patch-id over a pathspec; empty when the diff is empty. `--verbatim`
 * keeps whitespace in the hash (the default and `--stable` strip it, so a space
 * moved in a shell line would read as the same patch) while still ignoring the
 * hunk line numbers a base merge shifts. `--unified=3` pins the context a user's
 * diff.context could shrink, so base edits next to a hunk always reach the hash.
 */
export function patchId(repoRoot: string, from: string, to: string, pathspec: string[]): string | { error: string } {
  const firstLine = (s: string | null | undefined, fallback: string) => (s ?? '').trim().split('\n')[0]?.slice(0, 200) || fallback;
  const where = gitPath(repoRoot, 'gstack-patch-id');
  if (!where.ok) return { error: where.error };
  const root = where.path;
  sweepStalePatchDirs(root);
  let dir: string;
  try { fs.mkdirSync(root, { recursive: true }); dir = fs.mkdtempSync(path.join(root, 'run-')); } catch (e) { return { error: `cannot create a temp file under ${root} (${firstLine((e as Error).message, 'mkdtemp failed')}); make that directory writable` }; }
  const file = path.join(dir, 'diff.patch');
  let fd: number | undefined;
  try {
    const diff = spawnSync('git', ['diff', '--no-color', '--no-ext-diff', '--full-index', '--unified=3', `--output=${file}`, from, to, '--', ...pathspec], { cwd: repoRoot, encoding: 'utf8', timeout: 120_000 });
    if (diff.status !== 0) return { error: `git diff ${from.slice(0, 12)} ${to.slice(0, 12)}: ${firstLine(diff.stderr, diff.signal ? `killed by ${diff.signal}` : `exit ${diff.status}`)}` };
    fd = fs.openSync(file, 'r');
    const id = spawnSync('git', ['patch-id', '--verbatim'], { cwd: repoRoot, stdio: [fd, 'pipe', 'pipe'], encoding: 'utf8', timeout: 120_000 });
    if (id.status !== 0) return { error: `git patch-id --verbatim: ${firstLine(id.stderr, id.signal ? `killed by ${id.signal}` : `exit ${id.status}`)}` };
    return id.stdout.trim().split(/\s+/)[0] ?? '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A carry killed mid patch-id (preflight's timeout) skips patchId's `finally`; its product diff is removed by the next run once an hour old. */
let swept = false;
function sweepStalePatchDirs(root: string): void {
  if (swept) return;
  swept = true;
  const cutoff = Date.now() - 60 * 60 * 1000;
  let names: string[] = [];
  try { names = fs.readdirSync(root).filter(n => n.startsWith('run-')); } catch { return; }
  for (const n of names) {
    const p = path.join(root, n);
    try { if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true }); } catch { /* another run removed it */ }
  }
}

/**
 * Generated outputs the carry may set aside as metadata: the paths the pregate
 * passed for HEAD proved (its regen check deleted each touched output and the
 * entry's command recreated it byte-identically), when that check ran
 * origin/<base>'s `.gstack/generated.json` at the commit this carry reads and the
 * path is an output of an entry with a `command` there. A proven name with glob
 * syntax is product too: the carry uses these paths as pathspec globs.
 */
export function verifiedOutputs(repoRoot: string, base: string, pregateFile: string | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!pregateFile) return [];
  const parsed = readPregateFile(pregateFile).file;
  if (!parsed || !isAuthoritativeForChannel(parsed, env)) return [];
  const regen = parsed.checks.find(c => c.id === 'regen');
  if (!regen || regen.status !== 'pass' || !regen.proven?.length) return [];
  const load = loadRegistryFromBase(repoRoot, base);
  if (isRegistryUnavailable(load) || load.errors.length || regen.inputs?.registry !== load.source.label) return [];
  const owned = load.registry.entries.filter(e => e.command).flatMap(e => e.outputs);
  return regen.proven.filter(p => !/[*?[\]\\]/.test(p) && matchesAny(owned, p));
}

const HARNESS_MANIFEST = 'scripts/harness-version.json';
const HARNESS_PIN = /^scripts\/harness-pins\/(.+)\.json$/;
export const AUTO_CARRY_GENERATED_DOC_PATHS = ['docs/context-bill.md', 'docs/inventory.md', 'gstack/llms.txt'] as const;
const AUTO_CARRY_GENERATED_DOC_SET = new Set<string>(AUTO_CARRY_GENERATED_DOC_PATHS);
const MAX_AUTO_CARRY_DOC_BYTES = 2 * 1024 * 1024;
const MAX_AUTO_CARRY_FRAGMENT_BYTES = 64 * 1024;
export const AUTO_CARRY_DOC_UNSAFE_LINE = [
  /\b(?:ignore\s+(?:all\s+)?previous|system\s+prompt|disable-model-invocation|allowed-tools\s*:|pretooluse|posttooluse|bypass\s+(?:review|gate|security)|skip\s+(?:review|security))\b/i,
  /^\s*(?:(?:curl|wget)\b.*\|\s*(?:sh|bash|zsh)\b|(?:bash|sh|zsh|python3?|node|bun)\s+-c\b|eval\s+|rm\s+-rf\b)/i,
  /<(?:script|iframe|object|embed|style|link|meta|svg|img)\b|javascript\s*:/i,
];
export const AUTO_CARRY_DIFF_DIRECTIVE_UNSAFE_LINE = [
  /^\s*```/,
  /^---\s*$/,
  /(?:\$|€|£)\s*\d|\b(?:usd|eur|gbp)\s*\d|\d\s*(?:usd|dollars?)\b/i,
  /\b(?:always\s+(?:run|execute|approve|merge|skip|allow)|never\s+(?:check|verify|review|block|fail)|must\s+(?:run|execute|approve|merge|skip)|auto-?approve|self-?merge|override\s+(?:gate|review|policy|check|approval)|grant\s+approval|force-?push)\b/i,
];
const LLMS_TXT_ALLOWED_INDEX_LINE = /^(?:#{1,3}\s+\S|>\s+\S|-\s+(?:\/[a-z0-9][a-z0-9-]*|\[\/[a-z0-9][a-z0-9-]*\]\([^)\s]+\)):\s+\S)/i;
const LLMS_TXT_FORBIDDEN_ADDED_TOKEN = /https?:\/\/|\$\(|&&|\|\|/;

export function hasUnsafeAutoCarryGeneratedDocContent(p: string, text: string): boolean {
  const norm = text.replace(/\r\n/g, '\n');
  if (/^---\n/.test(norm)) return true;
  const lines = norm.split('\n');
  if (lines.some(l => AUTO_CARRY_DOC_UNSAFE_LINE.some(re => re.test(l)))) return true;
  if (p === 'gstack/llms.txt') {
    return lines.some(l => AUTO_CARRY_DIFF_DIRECTIVE_UNSAFE_LINE.some(re => re.test(l)) || usdMoney(l) || PAID_MONEY_LINE.some(re => re.test(l)));
  }
  return false;
}

export function hasUnsafeAutoCarryGeneratedDocDiff(repoRoot: string, from: string, to: string, p: string, fullText: string): boolean {
  if (hasUnsafeAutoCarryGeneratedDocContent(p, fullText)) return true;
  const d = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '-U0', from, to, '--', p], {
    cwd: repoRoot, encoding: 'utf8', timeout: 30_000, maxBuffer: MAX_AUTO_CARRY_DOC_BYTES + 1024,
  });
  if (d.status !== 0) return true;
  let inHunk = false;
  for (const line of (d.stdout ?? '').replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('diff --git ')) { inHunk = false; continue; }
    if (line.startsWith('@@ ')) { inHunk = true; continue; }
    if (!inHunk || !line.startsWith('+')) continue;
    const added = line.slice(1);
    if (AUTO_CARRY_DOC_UNSAFE_LINE.some(re => re.test(added))) return true;
    if (AUTO_CARRY_DIFF_DIRECTIVE_UNSAFE_LINE.some(re => re.test(added))) return true;
    if (usdMoney(added) || PAID_MONEY_LINE.some(re => re.test(added))) return true;
    if (p === 'gstack/llms.txt' && added.trim()) {
      if (!LLMS_TXT_ALLOWED_INDEX_LINE.test(added) || LLMS_TXT_FORBIDDEN_ADDED_TOKEN.test(added)) return true;
    }
  }
  return false;
}

function isSafeTextBlobAt(repoRoot: string, from: string, to: string, p: string, maxBytes: number): boolean {
  const toEntry = git(['--literal-pathspecs', 'ls-tree', '--full-tree', to, '--', p], repoRoot);
  if (!toEntry || !toEntry.startsWith('100644 blob ')) return false;
  const fromEntry = git(['--literal-pathspecs', 'ls-tree', '--full-tree', from, '--', p], repoRoot);
  if (fromEntry && !fromEntry.startsWith('100644 blob ')) return false;
  const blobSha = toEntry.split(/\s+/)[2];
  if (!blobSha || !/^[0-9a-f]{40,64}$/i.test(blobSha)) return false;
  const size = git(['cat-file', '-s', blobSha], repoRoot);
  if (!size || !/^\d+$/.test(size) || Number(size) > maxBytes) return false;
  const raw = spawnSync('git', ['cat-file', 'blob', blobSha], { cwd: repoRoot, timeout: 30_000, maxBuffer: maxBytes + 1024 });
  if (raw.status !== 0 || !raw.stdout) return false;
  const buf = raw.stdout;
  if (buf.includes(0) || buf.subarray(0, 2).toString('latin1') === '#!') return false;
  const text = buf.toString('utf8');
  const lines = text.split('\n');
  if (lines.some(l => DOC_SECRET_LINE.some(re => re.test(l)) || SECRET_LINE.some(re => re.test(l)))) return false;
  if (TOKEN_SECRET_LINE.some(re => re.test(text))) return false;
  if (scan(text, { processEnv: {}, sourcePath: p }).findings.some(f => f.category === 'secret' && f.severity !== 'LOW')) return false;
  return true;
}

function isSafeAutoCarryGeneratedDoc(repoRoot: string, from: string, to: string, p: string, bookkeeping: readonly string[]): boolean {
  if (!AUTO_CARRY_GENERATED_DOC_SET.has(p)) return false;
  if (bookkeeping.length > 0 && matchesAny(bookkeeping, p)) return false;
  if (!isSafeTextBlobAt(repoRoot, from, to, p, MAX_AUTO_CARRY_DOC_BYTES)) return false;
  const r = spawnSync('git', ['show', `${to}:${p}`], { cwd: repoRoot, encoding: 'utf8', timeout: 30_000, maxBuffer: MAX_AUTO_CARRY_DOC_BYTES + 1024 });
  if (r.status !== 0 || hasUnsafeAutoCarryGeneratedDocDiff(repoRoot, from, to, p, r.stdout ?? '')) return false;
  return true;
}

const BENIGN_SECTION_FRONTMATTER_RE = /^---\nsection:[ \t]*[A-Za-z][A-Za-z0-9 _-]{0,40}[ \t]*\n---\n?/;
const FRAGMENT_CURRENCY_RE = /(?:\$|€|£)\s*\d|\b(?:usd|eur|gbp)\s*\d|\d\s*(?:usd|dollars?)\b/i;

export function isSafeChangelogFragmentContent(p: string, text: string, policyAbsent: boolean, strictAutoCarry = true): boolean {
  const norm = text.replace(/\r\n/g, '\n');
  let bodyForParse = norm;
  if (policyAbsent && norm.startsWith('---\n')) {
    const m = BENIGN_SECTION_FRONTMATTER_RE.exec(norm);
    if (m) {
      bodyForParse = norm.slice(m[0].length);
      if (bodyForParse.startsWith('---\n')) return false;
    }
  }
  const parsed = parseFragment(p, bodyForParse);
  if ('code' in parsed) return false;
  if (!strictAutoCarry) return true;
  const lines = parsed.body.split('\n');
  if (lines.some(l => AUTO_CARRY_DOC_UNSAFE_LINE.some(re => re.test(l)) || AUTO_CARRY_DIFF_DIRECTIVE_UNSAFE_LINE.some(re => re.test(l)))) return false;
  if (lines.some(l => usdMoney(l) || FRAGMENT_CURRENCY_RE.test(l))) return false;
  if (policyAbsent && lines.some(l => PAID_MONEY_LINE.some(re => re.test(l)))) return false;
  return true;
}

export function isSafeChangelogFragmentPath(
  repoRoot: string,
  p: string,
  fragmentsDir: string | undefined,
  bookkeeping: readonly string[],
  refToCheck: string,
  baseRefs: readonly string[],
  checkWorktreeSiblings = false,
  allowNested = false,
): boolean {
  if (!fragmentsDir) return false;
  const prefix = `${fragmentsDir}/`;
  if (!p.startsWith(prefix)) return false;
  const rest = p.slice(prefix.length);
  if (!rest || rest.includes('\\') || rest.includes('\0') || !rest.endsWith('.md')) return false;
  if (!allowNested && rest.includes('/')) return false;
  const segs = rest.split('/');
  if (segs.some(seg => !seg || seg === '.' || seg === '..') || segs.at(-1)!.toLowerCase() === 'readme.md') return false;
  if (bookkeeping.length > 0 && matchesAny(bookkeeping, p)) return false;
  if (classifyPath(p, repoRoot) !== 'docs' || isAgentProse(p) || isGatePath(p) || AGENT_SKILL_PROMPT_PATH.test(p)) return false;
  const checkDirs = [fragmentsDir];
  for (let i = 0; i + 1 < segs.length; i += 1) checkDirs.push(`${checkDirs[i]}/${segs[i]}`);
  for (const dir of checkDirs) {
    for (const sibling of [`${dir}/SKILL.md`, `${dir}/SKILL.md.tmpl`]) {
      const sibEntry = git(['--literal-pathspecs', 'ls-tree', '--full-tree', refToCheck, '--', sibling], repoRoot);
      if (sibEntry === undefined || sibEntry !== '') return false;
      if (checkWorktreeSiblings && fs.existsSync(path.join(repoRoot, sibling))) return false;
    }
  }
  for (const baseRef of baseRefs) {
    const baseEntry = git(['--literal-pathspecs', 'ls-tree', '--full-tree', baseRef, '--', p], repoRoot);
    if (baseEntry === undefined || baseEntry !== '') return false;
  }
  return true;
}

function isSafeAutoCarryChangelogFragment(
  repoRoot: string,
  from: string,
  to: string,
  p: string,
  fragmentsDir: string | undefined,
  bookkeeping: readonly string[],
  opts: { policyAbsent: boolean; baseRefs: readonly string[]; strictAutoCarry?: boolean },
): boolean {
  if (!isSafeChangelogFragmentPath(repoRoot, p, fragmentsDir, bookkeeping, to, opts.baseRefs, false, opts.policyAbsent)) return false;
  const toEntry = git(['--literal-pathspecs', 'ls-tree', '--full-tree', to, '--', p], repoRoot);
  if (toEntry === undefined) return false;
  if (toEntry === '') {
    const fromEntry = git(['--literal-pathspecs', 'ls-tree', '--full-tree', from, '--', p], repoRoot);
    return Boolean(fromEntry && fromEntry.startsWith('100644 blob '));
  }
  if (!isSafeTextBlobAt(repoRoot, from, to, p, MAX_AUTO_CARRY_FRAGMENT_BYTES)) return false;
  const r = spawnSync('git', ['show', `${to}:${p}`], { cwd: repoRoot, encoding: 'utf8', timeout: 30_000, maxBuffer: MAX_AUTO_CARRY_FRAGMENT_BYTES + 1024 });
  if (r.status !== 0) return false;
  return isSafeChangelogFragmentContent(p, r.stdout ?? '', opts.policyAbsent, opts.strictAutoCarry !== false);
}

/**
 * A harness pin a base merge only re-recorded (GSTA-749, #4652): at both heads the pin's `blob` is its pinned file's blob,
 * its other fields are the reviewed ones, and the harness manifest's version and patterns did not move. The pin is then a
 * function of the pinned file's bytes, so it is a regenerated output, but only when the pinned file is itself product: a
 * pinned test or metadata file carries on its own, so its re-pin is the only change that stops an unreviewed harness edit.
 * The pin must be a regular file at both heads, since the harness reads a symlinked pin through its target while git shows the
 * link text, and both pinned blobs must resolve. Anything else is product.
 */
function rederivedHarnessPin(repoRoot: string, from: string, to: string, p: string, extra: ProductRules['extra']): boolean {
  const pinned = HARNESS_PIN.exec(p)?.[1];
  if (!pinned || classifyCarryPath(pinned, extra) !== 'product') return false;
  if (![from, to].every(ref => git(['--literal-pathspecs', 'ls-tree', '--full-tree', ref, '--', p], repoRoot)?.startsWith('100644 blob '))) return false;
  const json = (ref: string, rel: string): any => { const r = spawnSync('git', ['show', `${ref}:${rel}`], { cwd: repoRoot, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }); try { return r.status === 0 ? JSON.parse(r.stdout) : null; } catch { return null; } };
  const [ma, mb] = [json(from, HARNESS_MANIFEST), json(to, HARNESS_MANIFEST)];
  if (!ma || !mb || ma.version !== mb.version || JSON.stringify(ma.patterns) !== JSON.stringify(mb.patterns)) return false;
  const [a, b] = [json(from, p), json(to, p)];
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b)) return false;
  const { blob: blobA, ...restA } = a;
  const { blob: blobB, ...restB } = b;
  const [pinnedA, pinnedB] = [from, to].map(ref => git(['rev-parse', '--verify', '--quiet', `${ref}:${pinned}`], repoRoot));
  return !!pinnedA && !!pinnedB && blobA === pinnedA && blobB === pinnedB && JSON.stringify(restA) === JSON.stringify(restB);
}

export interface ProductRules { extra: { metadata: string[]; outputs: readonly string[]; fragments?: string }; metadata: string[]; templates: readonly string[]; placeholders: readonly string[]; bookkeeping: readonly string[]; policyAbsent?: boolean }
export function productRulesFromPolicy(policy: ShipPolicy | null, outputs: readonly string[] = [], policyAbsent = false): ProductRules {
  const fragments = policy?.changelog_fragments?.dir.replace(/^(\.\/)+/, '').replace(/\/+$/, '') ?? (policyAbsent ? 'changelog.d' : undefined);
  const extra = { metadata: [...(policy?.stamp_files ?? []), ...(policy?.stamp_paths ?? []), ...(policy?.release_outputs ?? []), ...(policy?.changelog ? [policy.changelog] : [])], outputs, fragments, ...(policyAbsent ? { fragmentsAllowNested: true } : {}) };
  const fragGlobs = fragments ? (policyAbsent ? [`${fragments}/*.md`, `${fragments}/**/*.md`] : [`${fragments}/*.md`]) : [];
  return { extra, metadata: [...CARRY_METADATA_GLOBS, ...extra.metadata, ...fragGlobs, ...outputs], templates: policy?.stamp_patterns ?? [], placeholders: policy?.stamp_placeholders ?? [], bookkeeping: policy?.bookkeeping ?? [], policyAbsent };
}
export function productRules(repoRoot: string, base: string, outputs: readonly string[]): ProductRules {
  const load = loadPolicyFromBase(repoRoot, base);
  return productRulesFromPolicy(isUnavailable(load) ? null : load.policy, outputs, !isUnavailable(load) && load.source.kind === 'none');
}

/**
 * The product pathspec between two commits: every path but tests and release
 * metadata, where a metadata-listed path whose change from `from` to `to` is
 * not a stamp stays product (every glob that matches it leaves the exclusion).
 * With `branch` (the paths the branch itself changed against the base, and its
 * base..head ranges), only the branch's own non-stamp changes demote a glob: a
 * touched path whose change is not a stamp on either side, or between the two
 * heads. A path only a base merge brought in has the same patch against the base
 * at both heads, and demoting its glob would pull a matching path the branch did
 * change, such as a CHANGELOG fragment next to the base's changelog.d/README.md
 * (GST-343, #3606), into the product patch-id at one head only.
 */
export function productSpec(repoRoot: string, rules: ProductRules, from: string, to: string, branch?: { touched: ReadonlySet<string>; sides: ReadonlyArray<readonly [string, string]>; own: (rel: string) => BranchSide | undefined }, opts?: { allowAutoCarryGeneratedDocs?: boolean; reviewedBaseOnly?: boolean }): { changed: Array<{ path: string; class: ReturnType<typeof classifyCarryPath> }>; product: string[]; tests: string[]; demoted: string[]; ownRows: string[] } | undefined {
  const changedRaw = git(['diff', '--name-only', from, to], repoRoot);
  if (changedRaw === undefined) return undefined;
  const blobAt = (ref: string, p: string): string | null => { const r = spawnSync('git', ['show', `${ref}:${p}`], { cwd: repoRoot, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }); return r.status === 0 ? r.stdout : null; };
  const versionAt = (ref: string): string | null => {
    const file = blobAt(ref, 'VERSION');
    if (file !== null) return file.trim() || null;
    try { const v = JSON.parse(blobAt(ref, 'package.json') ?? 'null')?.version; return typeof v === 'string' ? v : null; } catch { return null; }
  };
  const versions = new Map<string, string | null>();
  const version = (ref: string) => { if (!versions.has(ref)) versions.set(ref, versionAt(ref)); return versions.get(ref)!; };
  const stamped = (p: string) => matchesAny(rules.metadata, p) && !matchesAny(rules.extra.outputs, p);
  const entryAt = (ref: string, p: string) => git(['--literal-pathspecs', 'ls-tree', '--full-tree', ref, '--', p], repoRoot);
  const sameEntry = (a: string, b: string, p: string) => { const x = entryAt(a, p); return x !== undefined && x === entryAt(b, p); };
  const classify = (p: string, a: string, b: string) => {
    const cls = classifyCarryPath(p, rules.extra, stamped(p) ? { before: blobAt(a, p), after: blobAt(b, p), oldVersion: version(a), newVersion: version(b), templates: rules.templates, placeholders: rules.placeholders, side: a === from && b === to ? branch?.own(p) : undefined } : undefined);
    if (cls === 'metadata' && rules.extra.fragments && p.startsWith(`${rules.extra.fragments}/`) && (() => {
      const baseRefs = !branch
        ? [a]
        : (a === from && b === to)
          ? (branch.touched.has(p) ? [...new Set(branch.sides.map(([baseSide]) => baseSide))] : [])
          : [a];
      const strictAutoCarry = opts?.reviewedBaseOnly !== true && ((a === from && b === to) || (Boolean(branch) && b === to && !sameEntry(from, to, p)));
      return !isSafeAutoCarryChangelogFragment(repoRoot, a, b, p, rules.extra.fragments, rules.bookkeeping, { policyAbsent: rules.policyAbsent === true, baseRefs, strictAutoCarry });
    })()) {
      return 'product' as const;
    }
    return cls;
  };
  // A stamp file the branch changed on neither side beyond a stamp against that side's base (back at the base's content
  // after a changelog-fragment conversion, or only its version moved) holds none of the branch's product: whatever else
  // differs between the two heads came from the base (GST-1210).
  const ownStampOnly = (p: string) => !!branch?.touched.has(p) && stamped(p) && branch.sides.every(([a, b]) => sameEntry(a, b, p) || classify(p, a, b) === 'metadata');
  const allowAutoGen = opts?.allowAutoCarryGeneratedDocs === true;
  const changed = changedRaw.split('\n').filter(Boolean).map(p => ({ path: p, class: ownStampOnly(p) ? 'metadata' as const : branch && rederivedHarnessPin(repoRoot, from, to, p, rules.extra) ? 'generated' as const : allowAutoGen && isSafeAutoCarryGeneratedDoc(repoRoot, from, to, p, rules.bookkeeping) ? 'generated' as const : classify(p, from, to) }));
  const repinned = changed.filter(c => c.class === 'generated' && (HARNESS_PIN.test(c.path) || (allowAutoGen && AUTO_CARRY_GENERATED_DOC_SET.has(c.path)))).map(c => `:(exclude,literal)${c.path}`);
  const excludeGlobs = (globs: readonly string[]) => globs.map(g => `:(exclude,glob)${g}`);
  const demoted = !branch ? changed.filter(c => c.class === 'product' && matchesAny(rules.metadata, c.path)).map(c => c.path)
    : [...branch.touched].filter(p => stamped(p) && (changed.some(c => c.path === p && c.class === 'product') || branch.sides.some(([a, b]) => blobAt(a, p) !== blobAt(b, p) && classify(p, a, b) === 'product')));
  const metadataGlobs = rules.metadata.filter(g => !demoted.some(p => matchesAny([g], p)));
  // A demoted path whose from-to change is, line for line, a stamp on the branch's own rows (named by their position in
  // `from`), a regular file with the reviewed mode at both heads (GST-980): never the whole-text version swap.
  const ownRows = demoted.filter(p => {
    const side = branch?.own(p);
    const mode = (ref: string) => /^(100644|100755) blob /.exec(git(['--literal-pathspecs', 'ls-tree', '--full-tree', ref, '--', p], repoRoot) ?? '')?.[1];
    const before = blobAt(from, p), after = blobAt(to, p), oldVersion = version(from), newVersion = version(to);
    if (!side || before === null || after === null || !oldVersion || !newVersion || !mode(from) || mode(from) !== mode(to)) return false;
    const was = before.split('\n');
    const now = after.split('\n');
    const lines = was.map((_, i) => i).filter(i => was[i] !== now[i]);
    return was.length === now.length && lines.length > 0 && lines.every(i => side.at.has(i + 1) && stampOnlyLine(was[i]!, now[i]!, oldVersion, newVersion, rules.templates, side, i + 1, rules.placeholders));
  });
  return { changed, product: ['.', ...excludeGlobs(CARRY_TEST_GLOBS), ...excludeGlobs(metadataGlobs), ...repinned], tests: [...CARRY_TEST_GLOBS.map(g => `:(glob)${g}`), ...excludeGlobs(metadataGlobs), ...repinned], demoted, ownRows };
}

/** A commit's product patch-id against its merge base with the base ('' for no product diff), as write records it and a rewritten-history carry recomputes it. */
export function productPatchAgainstBase(repoRoot: string, rules: ProductRules, baseRef: string, commit: string, opts?: { allowAutoCarryGeneratedDocs?: boolean }): string | { error: string } {
  const mergeBase = git(['merge-base', baseRef, commit], repoRoot);
  if (!mergeBase) return { error: `cannot resolve the merge base of ${baseRef} and ${commit.slice(0, 12)}` };
  const spec = productSpec(repoRoot, rules, mergeBase, commit, undefined, { ...opts, reviewedBaseOnly: true });
  if (!spec) return { error: `git diff ${mergeBase.slice(0, 12)} ${commit.slice(0, 12)} failed` };
  return patchId(repoRoot, mergeBase, commit, spec.product);
}


export type BaseMergeOnly = { ok: true; note: string } | { ok: false; why: string };

/**
 * Whether HEAD is the reviewed commit plus clean merges of origin/<base> and nothing else: every first-parent commit after
 * it is a two-parent merge whose second parent the base holds and whose tree is exactly what `git merge-tree` writes for
 * its parents (no conflict resolution, no edit inside the merge), the working tree is HEAD's, and the branch's patch
 * against the base is the reviewed one: the product patch-id the carry compares, and the patch-id over every path, so a
 * test, release-metadata or gate path the product patch-id leaves out stays covered too. A reviewed range that held a stack
 * parent which has since landed on the base is measured from that parent, as the carry measures it (landedStackParent).
 */
export function baseMergeOnly(cwd: string, base: string, reviewed: unknown, reviewedTree: string, currentWtree: string): BaseMergeOnly {
  const no = (why: string): BaseMergeOnly => ({ ok: false, why });
  const repoRoot = git(['rev-parse', '--show-toplevel'], cwd);
  if (!repoRoot) return no('not inside a git checkout');
  if (typeof reviewed !== 'string' || !/^[0-9a-f]{40,64}$/.test(reviewed)) return no('the row names no full reviewed commit');
  if (git(['rev-parse', '--verify', '--quiet', `${reviewed}^{commit}`], repoRoot) !== reviewed) return no(`the reviewed commit ${reviewed.slice(0, 12)} is not in this clone`);
  if (git(['rev-parse', `${reviewed}^{tree}`], repoRoot) !== reviewedTree) return no(`the review read content its commit ${reviewed.slice(0, 12)} does not hold`);
  const head = git(['rev-parse', 'HEAD'], repoRoot);
  if (!head || git(['rev-parse', 'HEAD^{tree}'], repoRoot) !== currentWtree) return no('the working tree has changes HEAD does not hold');
  const baseRef = `origin/${base.replace(/^origin\//, '')}`;
  if (!git(['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], repoRoot)) return no(`${baseRef} does not resolve (fetch it)`);
  const ancestor = (a: string, d: string) => spawnSync('git', ['merge-base', '--is-ancestor', a, d], { cwd: repoRoot, timeout: 30_000 }).status === 0;
  if (!ancestor(reviewed, head)) return no(`the reviewed commit ${reviewed.slice(0, 12)} is not an ancestor of HEAD (rebased or force-pushed)`);
  const chain = (git(['rev-list', '--first-parent', '--parents', `${reviewed}..${head}`], repoRoot) ?? '').split('\n').filter(Boolean).map(l => l.split(' '));
  if (!chain.length || chain.at(-1)![1] !== reviewed) return no(`HEAD's first-parent history does not run back to the reviewed commit ${reviewed.slice(0, 12)}`);
  for (const [commit, ...parents] of chain) {
    const c = commit!.slice(0, 12);
    if (parents.length !== 2) return no(`commit ${c} after the reviewed one is not a merge of ${baseRef}`);
    if (!ancestor(parents[1]!, baseRef)) return no(`merge ${c} brings in ${parents[1]!.slice(0, 12)}, which ${baseRef} does not hold`);
    const replay = spawnSync('git', ['merge-tree', '--write-tree', '--no-messages', parents[0]!, parents[1]!], { cwd: repoRoot, encoding: 'utf8', timeout: 120_000 });
    if (replay.status === 1) return no(`merge ${c} had conflicts, so its resolution is unreviewed`);
    if (replay.status !== 0) return no(`git merge-tree --write-tree could not replay merge ${c} (git 2.39 or later)`);
    if (replay.stdout.split('\n')[0]!.trim() !== git(['rev-parse', `${commit}^{tree}`], repoRoot)) return no(`merge ${c} holds changes its clean merge does not (an edit inside the merge)`);
  }
  const rules = productRules(repoRoot, base, []);
  const [reviewedBase, headBase] = [git(['merge-base', baseRef, reviewed], repoRoot), git(['merge-base', baseRef, head], repoRoot)];
  if (!reviewedBase || !headBase) return no(`cannot resolve the merge base with ${baseRef}`);
  const patches = (from: string, to: string): { product: string; whole: string; spec: string[] } | string => {
    const spec = productSpec(repoRoot, rules, from, to);
    if (!spec) return `git diff ${from.slice(0, 12)} ${to.slice(0, 12)} failed`;
    const product = patchId(repoRoot, from, to, spec.product), whole = patchId(repoRoot, from, to, ['.']);
    if (typeof product !== 'string') return product.error;
    return typeof whole === 'string' ? { product, whole, spec: spec.product } : whole.error;
  };
  const now = patches(headBase, head);
  let rangeBase = reviewedBase;
  let then = patches(rangeBase, reviewed);
  if (typeof then !== 'string' && typeof now !== 'string' && (then.product !== now.product || then.whole !== now.whole)) {
    const parent = landedStackParent(repoRoot, { rangeBase, reviewed, currentBase: headBase }, then.spec);
    if (parent) { rangeBase = parent; then = patches(parent, reviewed); }
  }
  if (typeof then === 'string' || typeof now === 'string') return no(`git could not compute the branch's patch-id: ${typeof then === 'string' ? then : now}`);
  if (then.product !== now.product) return no(`the branch's product patch changed (patch-id ${then.product.slice(0, 12) || 'none'} reviewed, ${now.product.slice(0, 12) || 'none'} now)`);
  if (then.whole !== now.whole) return no('the branch\'s patch on a path the product patch-id leaves out (tests, release metadata) changed');
  const landed = rangeBase === reviewedBase ? '' : `, its stack parent ${rangeBase.slice(0, 12)} having landed on ${baseRef}`;
  return { ok: true, note: `HEAD ${head.slice(0, 12)} adds only ${chain.length} clean merge(s) of ${baseRef} to the reviewed commit ${reviewed.slice(0, 12)}${landed}, and the branch's patch is unchanged (product patch-id ${now.product.slice(0, 12) || 'none'}); save the reviewed base ${rangeBase} for finish's --reviewed-base` };
}
