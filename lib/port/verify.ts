import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertOwnedPath } from '../safe-report-root';
import { expandSpecEnv } from './cmd-vars';
import { assertAdapterSucceeded, clipRedactedTail, registerCleanupHook, runAdapterCommand, type AdapterRunResult } from './exec';
import {
  countBlobLines,
  createPrivateWorktree,
  decodeGitPathBytes,
  encodeGitPathBytes,
  encodeGitPathspecsZ,
  listTreeEntries,
  matchesAnyGlob,
  runGit,
  runGitBuffer,
} from './git';
import { parseTreeEntriesZBuffer } from './hard-git';
import { classifyDiffEntry, computeVerifyConfigSha, DEFAULT_LOCKFILE_GLOBS, isCountedSourcePath } from './plan';
import {
  PortError,
  type CommandSpec,
  type GitDiffEntry,
  type LoadedPortConfig,
  type PlanResult,
  type PlanVerifySummary,
  type SliceSpec,
  type TreeEntry,
} from './types';
import { checkVerifyCommandWarnings, formatStructuredWarning, verifyCmdRequiresFullExit } from './verify-cmd-check';
import { codeIdentifiers, hunkAtLine, hunkTokens, loadHunkFile, renderHunkFile, synthFilePart, type HunkFile } from './verify-hunks';
import {
  applyPlanHints,
  buildWorkSlices,
  bundleOf,
  canonicalizeSliceItemParts,
  computeMissingParitySlices,
  dragLaterParts,
  hasEarlierUnpulledPart,
  markReadiness,
  overCapSlicesWarning,
  packItemsBounded,
  packWorkForSnapshot,
  placeAtFront,
  rebindSliceParityFiles,
  rebuildPlanSlices,
  sliceLines,
  spillOverflow,
  type PathLineInfo,
  type VerifyItem,
  type WorkSlice,
} from './verify-items';

const MAX_PULL_ROUNDS = 4;
/** Past this many failing files outside the slice, one change broke the build at large: the named files are victims, so only bisecting finds the cause. */
const WIDESPREAD_FILES = 30;
/** A file smaller than this is moved whole; cutting it into regions buys nothing. */
const SPLIT_MIN_LINES = 40;
/** A name found in more pending regions than this is too common to say which region a failure needs. */
const MAX_IDENT_HITS = 6;
const DEFAULT_MAX_RUNS = 400;
const PATH_RE = /(?:[A-Za-z0-9_@.+~-]+\/)*[A-Za-z0-9_@.+~-]+\.[A-Za-z0-9_]+/g;
const QUOTED_RE = /['"`]([^'"`\s]{2,200})['"`]/g;

export interface PlanPostContext {
  repoRoot: string;
  loaded: LoadedPortConfig;
  mergeBase: string;
  trunkSha: string;
  diffEntries: readonly GitDiffEntry[];
  cutMode: SliceSpec['cut_mode'];
  trunkTree?: ReadonlyMap<string, TreeEntry>;
}

export interface VerifyPlanOpts {
  verify: boolean;
  allowRepoCommands: boolean;
  maxOutputBytes: number;
  maxRuns?: number;
  onProgress?: (plan: PlanResult) => void;
  log?: (line: string) => void;
}

interface CheckOutcome {
  ok: boolean;
  stage: 'verify' | 'smoke';
  output: string;
  redactedTail: string;
  tree: string;
}

interface Ctx {
  post: PlanPostContext;
  opts: VerifyPlanOpts;
  wt: string;
  readonly cap: number;
  work: WorkSlice[];
  lastTree: string;
  frontierTree: string;
  frontierSoloFailed: Set<VerifyItem>;
  parked: VerifyItem[];
  known: Set<string>;
  summary: PlanVerifySummary;
  unrepaired: VerifyItem[];
  lastDiagnostics: string;
  setupSig: string | null;
  setupKeep: Set<string>;
  plan: PlanResult;
  info: Map<string, PathLineInfo>;
  trunkTree: ReadonlyMap<string, TreeEntry>;
}

export function pathLineInfo(post: PlanPostContext, lineMode: PlanResult['line_count_mode']): Map<string, PathLineInfo> {
  const info = new Map<string, PathLineInfo>();
  const oldSides = new Map<string, PathLineInfo>();
  const strictMemberGlobs = post.loaded.memberMap.filter((m) => m.strict).flatMap((m) => m.paths);
  const toInfo = (entry: GitDiffEntry): PathLineInfo => {
    const c = classifyDiffEntry(entry, post.loaded.config.paths, lineMode);
    const strictByMember =
      strictMemberGlobs.length > 0 &&
      (matchesAnyGlob(entry.path, strictMemberGlobs) ||
        Boolean(entry.oldPath && matchesAnyGlob(entry.oldPath, strictMemberGlobs)));
    const strict = c.strict || strictByMember;
    const strictReasons = strictByMember && !c.strictReasons.includes('member_strict')
      ? [...c.strictReasons, 'member_strict']
      : c.strictReasons;
    return { counted: c.countedSource, lines: c.countedSource ? c.lines : 0, excluded: !c.countedSource && c.excluded ? c.lines : 0, strict, strictReasons };
  };
  for (const entry of post.diffEntries) {
    const li = toInfo(entry);
    if (entry.status.startsWith('R') && entry.oldPath && entry.oldPath !== entry.path && !entry.binary) {
      const whole = (p: string, status: string, added: number, deleted: number): PathLineInfo => toInfo({ ...entry, path: p, oldPath: undefined, status, added, deleted });
      const added = whole(entry.path, 'A', countBlobLines(post.repoRoot, entry.newOid) ?? 0, 0);
      li.renamedFrom = entry.oldPath;
      li.apart = { lines: added.lines, excluded: added.excluded };
      oldSides.set(entry.oldPath, whole(entry.oldPath, 'D', 0, countBlobLines(post.repoRoot, entry.oldOid) ?? 0));
    }
    info.set(entry.path, li);
  }
  for (const [oldPath, li] of oldSides) if (!info.has(oldPath)) info.set(oldPath, li);
  return info;
}

function isExistingWorktreeFile(worktreeDir: string, rel: string): boolean {
  if (!rel || path.isAbsolute(rel) || rel.startsWith('node_modules/') || rel.includes('/node_modules/') || rel.split('/').includes('..')) {
    return false;
  }
  try {
    return fs.statSync(path.join(worktreeDir, rel)).isFile();
  } catch {
    return false;
  }
}

/** Finds repository paths named in tool output (`src/a.ts(3,1)`, `--> src/a.rs:3:1`, absolute stack frames). */
export function parseDiagnosticPaths(output: string, worktreeDir: string, known: ReadonlySet<string>): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const text = output.split(worktreeDir + '/').join('');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.length > 2000 ? rawLine.slice(0, 2000) : rawLine;
    for (const m of line.matchAll(PATH_RE)) {
      const candidate = m[0].replace(/^\.\//, '');
      if (!known.has(candidate) && !isExistingWorktreeFile(worktreeDir, candidate)) continue;
      const lines = found.get(candidate) ?? [];
      if (lines.length < 20) lines.push(line);
      found.set(candidate, lines);
    }
  }
  return found;
}

function stripExt(p: string): string {
  return p.replace(/\.[A-Za-z0-9_]+$/, '');
}

/** Module-style specifiers quoted in a failing file's diagnostics, resolved against that file's directory. */
export function referencedPaths(failingPath: string, lines: readonly string[], candidates: readonly string[]): string[] {
  const out = new Set<string>();
  for (const line of lines) {
    for (const m of line.matchAll(QUOTED_RE)) {
      const spec = m[1]!;
      if (!spec.includes('/')) continue;
      const resolved = spec.startsWith('.') ? path.posix.normalize(path.posix.join(path.posix.dirname(failingPath), spec)) : spec.replace(/^[@~]\//, '');
      const want = stripExt(resolved);
      for (const cand of candidates) {
        const have = stripExt(cand);
        if (cand !== failingPath && (have === want || have.endsWith('/' + want))) out.add(cand);
      }
    }
  }
  return [...out];
}

function git(ctx: Pick<Ctx, 'wt'>, args: string[], input?: string | Buffer): string {
  const res = runGit(ctx.wt, args, { timeout: 300_000, input });
  if (!res.ok) throw new PortError('PORT_ADAPTER_FAILED', 'could not build the slice checkout (git ' + args.slice(0, 3).join(' ') + '): ' + res.stderr.trim().slice(0, 400));
  return res.stdout.trim();
}

function listWorktreeExtras(wt: string): string[] {
  const res = runGitBuffer(wt, ['ls-files', '--others', '--directory', '-z'], { timeout: 60_000 });
  if (!res.ok || !res.stdoutBuf || res.stdoutBuf.length === 0) return [];
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < res.stdoutBuf.length; i += 1) {
    if (res.stdoutBuf[i] !== 0) continue;
    if (i > start) out.push(decodeGitPathBytes(res.stdoutBuf.subarray(start, i)));
    start = i + 1;
  }
  return out;
}

function cleanUntrackedForMaterialize(ctx: Ctx): void {
  if (ctx.setupKeep.size === 0) {
    git(ctx, ['clean', '-fdx']);
    return;
  }
  const kept = [...ctx.setupKeep];
  for (const rel of listWorktreeExtras(ctx.wt)) {
    if (ctx.setupKeep.has(rel) || kept.some((k) => k.startsWith(rel))) continue;
    const trimmed = rel.endsWith('/') ? rel.slice(0, -1) : rel;
    if (!trimmed) continue;
    const target = assertOwnedPath(ctx.wt, trimmed);
    fs.rmSync(target, { recursive: true, force: true });
  }
}

function materialize(ctx: Ctx, prevTree: string, items: readonly VerifyItem[]): string {
  git(ctx, ['read-tree', '--reset', '-u', prevTree]);
  cleanUntrackedForMaterialize(ctx);
  const files = items.filter((it) => it.kind === 'file').map((it) => it.path);
  for (let i = 0; i < files.length; i += 200) {
    git(ctx, ['--literal-pathspecs', 'checkout', ctx.post.trunkSha, '--pathspec-from-file=-', '--pathspec-file-nul'], encodeGitPathspecsZ(files.slice(i, i + 200)));
  }
  const deletes = items.flatMap((it) => (it.kind === 'delete' ? [it.path] : it.renamedFrom !== undefined ? [it.renamedFrom] : []));
  for (let i = 0; i < deletes.length; i += 200) {
    git(ctx, ['--literal-pathspecs', 'rm', '-q', '-f', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], encodeGitPathspecsZ(deletes.slice(i, i + 200)));
  }
  const parts = items.filter((it) => it.kind === 'part').sort((a, b) => a.path.localeCompare(b.path) || a.part!.part_index - b.part!.part_index);
  for (const it of parts) {
    const res = runGit(ctx.wt, ['apply', '--index', '--whitespace=nowarn', '-'], { timeout: 60_000, input: it.part!.patch });
    if (!res.ok) throw new PortError('PORT_ADAPTER_FAILED', 'file part ' + it.key + ' does not apply in this order: ' + res.stderr.trim().slice(0, 300));
  }
  const byFile = new Map<HunkFile, Set<number>>();
  for (const it of items) {
    if (it.kind !== 'hunk') continue;
    if (!byFile.has(it.hunk!.file)) byFile.set(it.hunk!.file, new Set(it.hunk!.file.landed));
    byFile.get(it.hunk!.file)!.add(it.hunk!.id);
  }
  for (const [hf, ids] of byFile) {
    const oid = git(ctx, ['hash-object', '-w', '--stdin'], renderHunkFile(hf, ids));
    const rawPath = encodeGitPathBytes(hf.path);
    git(ctx, ['update-index', '-z', '--index-info'], Buffer.concat([Buffer.from(hf.newMode + ' ' + oid + '\t'), rawPath, Buffer.from([0])]));
    git(ctx, ['checkout-index', '-f', '-z', '--stdin'], Buffer.concat([rawPath, Buffer.from([0])]));
  }
  return git(ctx, ['write-tree']);
}

async function runStage(ctx: Ctx, name: string, spec: CommandSpec, label: string, tmp: string): Promise<AdapterRunResult> {
  const vars = { worktree: ctx.wt, slice: label, tmp };
  const res = await runAdapterCommand({
    name,
    spec,
    cwd: ctx.wt,
    allowRepoCommands: ctx.opts.allowRepoCommands,
    configProvenance: ctx.post.loaded.trust === 'base' ? 'base' : 'candidate',
    vars,
    extraEnv: expandSpecEnv(spec, vars),
    envPassthrough: ctx.post.loaded.config.commands?.env_passthrough,
    timeoutMs: ctx.post.loaded.config.commands?.timeout_ms,
    maxOutputBytes: ctx.opts.maxOutputBytes,
  });
  if (res.outputCapExceeded) throw new PortError('PORT_ADAPTER_OUTPUT_CAP', name + ' exceeded commands.max_output_bytes (' + ctx.opts.maxOutputBytes + ')');
  if (res.timedOut) throw new PortError('PORT_ADAPTER_TIMEOUT', name + ' timed out after ' + res.durationMs + 'ms');
  return res;
}

const RUNTIME_CRASH_RE =
  /(?:^\s+at\s+(?:.*\()?[^()\n]+:\d+(?::\d+)?\)?\s*$|^Traceback \(most recent call last\):|^thread '[^']*' panicked at|^panic:|\bFATAL ERROR:|\bJavaScript heap out of memory\b|\b(?:SyntaxError|ReferenceError|TypeError|RangeError|URIError|UnhandledPromiseRejection):)/m;

function compilerErrorPaths(output: string, worktreeDir: string, known: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  const text = output.split(worktreeDir + '/').join('');
  const hasRustError = /^error(?:\[E\d+\])?:/m.test(text);
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.length > 2000 ? rawLine.slice(0, 2000) : rawLine;
    const m =
      /^\s*([^\s:()]+)\(\d+,\d+\):\s*error\b/i.exec(line) ??
      /^\s*([^\s:()]+):\d+(?::\d+)?:\s*(?:fatal\s+)?error\b/i.exec(line) ??
      (hasRustError ? /^\s*-->\s*([^\s:()]+):\d+(?::\d+)?/.exec(line) : null);
    if (!m) continue;
    const clean = m[1]!.replace(/^\.\//, '');
    if (clean.startsWith('node_modules/') || clean.includes('/node_modules/') || clean.split('/').includes('..')) continue;
    if (!known.has(clean) && !isExistingWorktreeFile(worktreeDir, clean)) continue;
    out.add(clean);
  }
  return out;
}

function failsInScope(ctx: Ctx, res: AdapterRunResult, output: string): boolean {
  const cmds = ctx.post.loaded.config.commands;
  if ((cmds?.verify_scope ?? 'all') === 'all' || (cmds?.verify_cmd && verifyCmdRequiresFullExit(cmds.verify_cmd))) return true;
  if (res.signalCode !== null || res.exitCode === null || res.exitCode >= 128 || res.stdoutTruncated || res.stderrTruncated) return true;
  if (RUNTIME_CRASH_RE.test(output)) return true;
  const anyDiag = parseDiagnosticPaths(output, ctx.wt, ctx.known);
  if ([...anyDiag.keys()].some((p) => isCountedSourcePath(p, ctx.post.loaded.config.paths))) return true;
  const errPaths = compilerErrorPaths(output, ctx.wt, ctx.known);
  if (errPaths.size === 0) return true;
  return [...errPaths].some((p) => isCountedSourcePath(p, ctx.post.loaded.config.paths));
}

async function check(ctx: Ctx, label: string, prevTree: string, items: readonly VerifyItem[]): Promise<CheckOutcome> {
  const commands = ctx.post.loaded.config.commands!;
  if (ctx.summary.runs >= (ctx.opts.maxRuns ?? DEFAULT_MAX_RUNS)) {
    throw incomplete(ctx, 'stopped after ' + ctx.summary.runs + ' verify runs (--max-verify-runs); the slices verified so far are kept');
  }
  ctx.summary.runs += 1;
  const tree = materialize(ctx, prevTree, items);
  const lockGlobs = ctx.post.loaded.config.paths.lockfile_globs ?? DEFAULT_LOCKFILE_GLOBS;
  const applied = [...ctx.work.filter((s) => s.tree).flatMap((s) => s.items), ...items];
  const sig = applied.filter((it) => matchesAnyGlob(it.path, lockGlobs)).map((it) => it.key).sort().join('\n');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-port-verify-')));
  try {
    if (commands.setup_cmd && sig !== ctx.setupSig) {
      if (ctx.setupSig !== null) {
        ctx.setupKeep.clear();
        git(ctx, ['clean', '-fdx']);
      }
      assertAdapterSucceeded('commands.setup_cmd', await runStage(ctx, 'commands.setup_cmd', commands.setup_cmd, label, tmp), ctx.opts.maxOutputBytes);
      ctx.setupSig = sig;
      ctx.setupKeep = new Set(listWorktreeExtras(ctx.wt));
    }
    const stages: Array<['verify' | 'smoke', CommandSpec | undefined]> = [['verify', commands.verify_cmd], ['smoke', commands.smoke_cmd]];
    for (const [stage, spec] of stages) {
      if (!spec) continue;
      const res = await runStage(ctx, 'commands.' + stage + '_cmd', spec, label, tmp);
      if (res.exitCode === 0 && !res.signalCode) continue;
      const output = res.stdoutRaw.toString('utf8') + '\n' + res.stderrRaw.toString('utf8');
      if (stage === 'verify' && !failsInScope(ctx, res, output)) continue;
      const redactedTail = clipRedactedTail((res.stdoutRedacted + '\n' + res.stderrRedacted).trim(), 1500);
      const named = [...parseDiagnosticPaths(output, ctx.wt, ctx.known).keys()];
      ctx.opts.log?.('verify: ' + label + ' run ' + ctx.summary.runs + ' ' + stage + '=fail exit=' + (res.exitCode ?? res.signalCode) + ' names ' + named.length + ' file(s)' + (named.length > 0 ? ': ' + named.slice(0, 4).join(', ') : ''));
      return { ok: false, stage, output, redactedTail, tree };
    }
    if (git(ctx, ['write-tree']) !== tree || !runGit(ctx.wt, ['diff', '--quiet']).ok) {
      const changed = runGit(ctx.wt, ['diff', '--name-only', tree]).stdout.trim().split('\n').filter(Boolean);
      const msg = 'verify/smoke modified tracked file(s) during check' + (changed.length > 0 ? ' (' + changed.slice(0, 6).join(', ') + ')' : '') + '; cannot certify a tree that differs from what passed';
      ctx.opts.log?.('verify: ' + label + ' run ' + ctx.summary.runs + ' dirty tracked tree' + (changed.length > 0 ? ': ' + changed.slice(0, 4).join(', ') : ''));
      return { ok: false, stage: 'verify', output: msg, redactedTail: clipRedactedTail(msg, 600), tree };
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  ctx.opts.log?.('verify: ' + label + ' run ' + ctx.summary.runs + ' pass (' + items.length + ' items, ' + sliceLines(items) + ' lines)');
  return { ok: true, stage: 'verify', output: '', redactedTail: '', tree };
}

function snapshot(ctx: Ctx): PlanResult {
  const tail = ctx.parked.length > 0 || ctx.unrepaired.length > 0 ? [...ctx.parked, ...ctx.unrepaired] : [];
  const work = packWorkForSnapshot(ctx.work, tail, ctx.cap, ctx.plan.line_count_mode);
  const slices = rebuildPlanSlices(work, { cutMode: ctx.post.cutMode, mergeBase: ctx.post.mergeBase, trunkSha: ctx.post.trunkSha, lineMode: ctx.plan.line_count_mode });
  rebindSliceParityFiles(slices, { ...ctx.post, trunkTree: ctx.trunkTree });
  const missingParitySlices = computeMissingParitySlices(slices, ctx.post.loaded, isCountedSourcePath);
  const firstUnverified = markReadiness(slices, ctx.cap);
  const verified = slices.filter((s) => s.verification === 'verified').length;
  const summary: PlanVerifySummary = { ...ctx.summary, verified_slices: verified, total_slices: slices.length, first_unverified_slice: firstUnverified };
  if (ctx.unrepaired.length > 0) summary.unrepaired = { items: ctx.unrepaired.map((it) => it.key), diagnostics: ctx.lastDiagnostics };
  const overCapWarn = overCapSlicesWarning(slices, ctx.cap);
  const baseWarnings = [...(ctx.plan.warnings ?? [])];
  for (const sw of ctx.summary.warnings ?? []) {
    const line = formatStructuredWarning(sw);
    if (!baseWarnings.includes(line)) baseWarnings.push(line);
  }
  const warnings = overCapWarn ? [...baseWarnings, overCapWarn] : baseWarnings;
  return { ...ctx.plan, slices, missing_parity_slices: missingParitySlices, plan_status: firstUnverified ? 'partial' : slices.length > 0 ? 'verified' : 'draft', verify: summary, ...(warnings.length > 0 ? { warnings } : {}) };
}

function incomplete(ctx: Ctx, why: string): PortError {
  const snap = snapshot(ctx);
  const v = snap.verify!;
  return new PortError('PORT_SLICE_VERIFY_FAILED', why + '; verified up to slice ' + v.verified_slices + ' of ' + v.total_slices + ', first unverified slice ' + (v.first_unverified_slice ?? 'none'), { gateResult: snap });
}

interface PullPlan {
  pulls: VerifyItem[];
  rescued: Set<string>;
  jumps: Map<string, number>;
  pendingAt: Map<string, number>;
}

function planPulls(ctx: Ctx, index: number, ws: WorkSlice, diag: ReadonlyMap<string, string[]>, banned: ReadonlySet<VerifyItem>, allowPulls: boolean): PullPlan {
  const pending = new Map<string, { item: VerifyItem; at: number }>();
  const pendingHunks: Array<{ item: VerifyItem; at: number }> = [];
  for (let i = index + 1; i < ctx.work.length; i += 1) {
    for (const it of ctx.work[i]!.items) {
      if (it.kind === 'hunk') {
        pendingHunks.push({ item: it, at: i });
        continue;
      }
      const prev = pending.get(it.path);
      if (!prev || (it.kind === 'part' && prev.item.kind === 'part' && it.part!.part_index < prev.item.part!.part_index)) pending.set(it.path, { item: it, at: i });
      if (it.renamedFrom !== undefined && !pending.has(it.renamedFrom)) pending.set(it.renamedFrom, { item: it, at: i });
    }
  }
  const out: PullPlan = { pulls: [], rescued: new Set(), jumps: new Map(), pendingAt: new Map([...pending].map(([p, v]) => [p, v.at])) };
  let room = ctx.cap - sliceLines(ws.items);
  const tryPull = (failing: string, target: { item: VerifyItem; at: number } | undefined): void => {
    if (!target) return;
    const group = bundleOf(ctx.work[target.at]!, [target.item]).filter((it) => it === target.item || (target.item.group !== undefined && it.group === target.item.group));
    const cost = sliceLines(group.filter((it) => !out.pulls.includes(it)));
    const usable = allowPulls && group.every((it) => !banned.has(it) && it.strict === ws.strict) && !hasEarlierUnpulledPart(ctx.work, index + 1, group, out.pulls) && cost <= room;
    if (!usable) {
      if (ws.items.some((it) => it.path === failing)) out.jumps.set(failing, target.at);
      return;
    }
    for (const it of group) if (!out.pulls.includes(it)) out.pulls.push(it);
    room -= cost;
    out.rescued.add(failing);
  };
  const pendingPaths = [...pending.keys()];
  for (const [failing, lines] of diag) {
    if (pending.has(failing)) tryPull(failing, pending.get(failing));
    else if (ws.items.some((it) => it.path === failing)) tryPull(failing, pending.get(referencedPaths(failing, lines, pendingPaths)[0] ?? ''));
  }
  if (allowPulls && pendingHunks.length > 0) pullNamedHunks(ws, diag, pendingHunks, banned, out, room);
  return out;
}

/** Pulls the pending regions that mention a code name the failure prints, when few enough regions mention it to be a real lead. */
function pullNamedHunks(ws: WorkSlice, diag: ReadonlyMap<string, string[]>, pendingHunks: ReadonlyArray<{ item: VerifyItem; at: number }>, banned: ReadonlySet<VerifyItem>, out: PullPlan, roomLeft: number): void {
  const wanted = new Map<string, Set<string>>();
  for (const [failing, lines] of diag) {
    for (const name of codeIdentifiers(lines.join('\n'))) wanted.set(name, (wanted.get(name) ?? new Set()).add(failing));
  }
  const hits = new Map<string, VerifyItem[]>();
  for (const { item } of pendingHunks) {
    for (const name of hunkTokens(item.hunk!.file.hunks[item.hunk!.id]!)) if (wanted.has(name)) hits.set(name, [...(hits.get(name) ?? []), item]);
  }
  let room = roomLeft;
  for (const [name, items] of hits) {
    if (items.length > MAX_IDENT_HITS) continue;
    for (const it of items) {
      if (out.pulls.includes(it) || banned.has(it) || it.strict !== ws.strict || it.lines > room) continue;
      out.pulls.push(it);
      room -= it.lines;
      for (const failing of wanted.get(name)!) out.rescued.add(failing);
    }
  }
}

/** Slice items imported by a failing file the slice does not carry: the change that broke it, sent to land with that file's own change. */
function blameImports(ctx: Ctx, ws: WorkSlice, diag: ReadonlyMap<string, string[]>, plan: PullPlan): VerifyItem[] {
  const own = [...new Set(ws.items.map((it) => it.path))];
  const blamed: VerifyItem[] = [];
  for (const failing of diag.keys()) {
    if (own.includes(failing) || plan.rescued.has(failing) || failing.split('/').includes('..')) continue;
    let lines: string[];
    try {
      const st = fs.lstatSync(path.join(ctx.wt, failing));
      if (!st.isFile() || st.size > 2_000_000) continue;
      lines = fs.readFileSync(path.join(ctx.wt, failing), 'utf8').split(/\r?\n/).map((l) => (l.length > 2000 ? l.slice(0, 2000) : l));
    } catch {
      continue;
    }
    const at = plan.pendingAt.get(failing);
    const names = codeIdentifiers((diag.get(failing) ?? []).join('\n'));
    for (const p of referencedPaths(failing, lines, own)) {
      if (at !== undefined) plan.jumps.set(p, Math.max(plan.jumps.get(p) ?? 0, at));
      for (const it of ws.items) {
        if (it.path !== p || blamed.includes(it)) continue;
        if (it.kind === 'hunk' && !names.some((n) => hunkTokens(it.hunk!.file.hunks[it.hunk!.id]!).has(n))) continue;
        blamed.push(it);
      }
    }
  }
  return blamed;
}

/** Slice items a failing run names, unless the failure is widespread and the named files are only victims. */
function namedItems(ctx: Ctx, output: string, items: readonly VerifyItem[]): { diag: Map<string, string[]>; named: VerifyItem[] } {
  const diag = parseDiagnosticPaths(output, ctx.wt, ctx.known);
  const outside = [...diag.keys()].filter((p) => !items.some((it) => it.path === p)).length;
  if (outside > Math.max(WIDESPREAD_FILES, 2 * items.length)) return { diag: new Map(), named: [] };
  const named = items.filter((it) => it.kind !== 'hunk' && diag.has(it.path));
  const byFile = new Map<HunkFile, VerifyItem[]>();
  for (const it of items) if (it.kind === 'hunk' && diag.has(it.path)) byFile.set(it.hunk!.file, [...(byFile.get(it.hunk!.file) ?? []), it]);
  for (const [hf, its] of byFile) {
    const ids = new Set([...hf.landed, ...its.map((it) => it.hunk!.id)]);
    const at = new RegExp(hf.path.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&') + '[(:](\\d+)');
    for (const line of diag.get(hf.path) ?? []) {
      const m = at.exec(line);
      const hit = m ? hunkAtLine(hf, ids, Number.parseInt(m[1]!, 10)) : null;
      const item = hit === null ? undefined : its.find((it) => it.hunk!.id === hit);
      if (item && !named.includes(item)) named.push(item);
    }
  }
  return { diag, named };
}

/** Replaces a file's pending change with one item per changed region, so the loop can land the regions in any order. */
function splitIntoRegions(ctx: Ctx, index: number, filePath: string): number {
  const pending = ctx.work.slice(index).flatMap((s) => s.items.filter((it) => it.path === filePath));
  const li = ctx.info.get(filePath);
  if (!li?.counted || li.renamedFrom !== undefined || pending.length === 0 || pending.some((it) => (it.kind !== 'file' && it.kind !== 'part') || it.strict || it.group !== undefined)) return 0;
  const hf = loadHunkFile(ctx.wt, filePath, ctx.lastTree, ctx.post.trunkSha, ctx.plan.line_count_mode);
  if (!hf) return 0;
  const ws = ctx.work[index]!;
  const at = Math.max(0, ws.items.findIndex((it) => it.path === filePath));
  for (const s of ctx.work.slice(index)) s.items = s.items.filter((it) => it.path !== filePath);
  const regionId = (n: number): string => filePath + '#region-' + String(n + 1);
  const made: VerifyItem[] = hf.hunks.map((h) => ({
    key: regionId(h.id), path: filePath, kind: 'hunk', hunk: { file: hf, id: h.id },
    lines: h.lines, excluded: 0, strict: false, strictReasons: [], deferrals: 0,
  }));
  ws.items.splice(at, 0, ...made);
  return made.length;
}

/** Source lines the slice will be counted at once its regions are written as file parts. */
function countedSliceLines(ctx: Ctx, ws: WorkSlice): number {
  const byFile = new Map<HunkFile, number[]>();
  for (const it of ws.items) if (it.kind === 'hunk') byFile.set(it.hunk!.file, [...(byFile.get(it.hunk!.file) ?? []), it.hunk!.id]);
  let total = sliceLines(ws.items.filter((it) => it.kind !== 'hunk'));
  for (const [hf, ids] of byFile) total += synthFilePart(hf, hf.landed, new Set([...hf.landed, ...ids]), ctx.plan.line_count_mode).lines;
  return total;
}

/** Halves the slice until a failing prefix names its own items, or one item is left as the cause. */
async function bisectCulprit(ctx: Ctx, label: string, prevTree: string, ws: WorkSlice, knownPass: number): Promise<{ culprits: VerifyItem[]; knownPass: number }> {
  let lo = Math.min(knownPass, ws.items.length - 1);
  let hi = ws.items.length;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    const prefix = ws.items.slice(0, mid);
    const out = await check(ctx, label + ' bisect ' + mid + '/' + ws.items.length, prevTree, prefix);
    if (out.ok) {
      lo = mid;
      continue;
    }
    hi = mid;
    const named = namedItems(ctx, out.output, prefix).named;
    if (named.length > 0) return { culprits: named, knownPass: lo };
  }
  return { culprits: [ws.items[hi - 1]!], knownPass: lo };
}

function onVerifiedProgress(ctx: Ctx, index: number): void {
  ctx.frontierTree = ctx.lastTree;
  ctx.frontierSoloFailed.clear();
  if (ctx.parked.length === 0) return;
  ctx.work.push(...packItemsBounded(ctx.parked.splice(0), ctx.cap));
  spillOverflow(ctx.work, index + 1, ctx.cap);
}

function deferItems(ctx: Ctx, index: number, ws: WorkSlice, seeds: readonly VerifyItem[], jumps: ReadonlyMap<string, number>, reason: string, action: 'defer' | 'bisect_defer'): void {
  if (ctx.frontierTree !== ctx.lastTree) {
    ctx.frontierTree = ctx.lastTree;
    ctx.frontierSoloFailed.clear();
  }
  const moving = bundleOf(ws, seeds);
  const pendingExists = ctx.work.slice(index + 1).some((s) => s.items.length > 0);
  ws.items = ws.items.filter((it) => !moving.includes(it));
  const emptied = ws.items.length === 0;
  ctx.summary.repairs.push({ slice: 'slice-' + String(index + 1).padStart(2, '0'), action, items: moving.map((it) => it.key).slice(0, 40), reason });
  ctx.opts.log?.('verify: slice-' + String(index + 1).padStart(2, '0') + ' repair ' + action + ' ' + moving.length + ' item(s): ' + moving.slice(0, 3).map((it) => it.key).join(', '));
  if (emptied && moving.every((it) => ctx.frontierSoloFailed.has(it))) {
    const dragged = dragLaterParts(ctx.work, moving, index + 1, ctx.work.length);
    ctx.parked.push(...moving, ...dragged);
    return;
  }
  if (!pendingExists) {
    if (emptied) for (const it of moving) ctx.frontierSoloFailed.add(it);
    for (const it of moving) it.deferrals += 1;
    placeAtFront(ctx.work, ctx.work.length, moving);
    return;
  }
  if (emptied) for (const it of moving) ctx.frontierSoloFailed.add(it);
  let target = index + 1;
  for (const it of moving) {
    const backoff = index + 2 ** Math.min(it.deferrals + (action === 'bisect_defer' ? 1 : 0), 5);
    target = Math.max(target, jumps.get(it.path) ?? backoff);
    it.deferrals += 1;
  }
  target = Math.min(target, ctx.work.length);
  const strict = moving.some((it) => it.strict);
  const dest = ctx.work[target];
  const mergeIntoDest = Boolean(dest && dest.strict === strict && !dest.tree);
  const insertAt = mergeIntoDest ? target : dest ? target + 1 : target;
  const dragged = dragLaterParts(ctx.work, moving, index + 1, insertAt);
  const payload = [...moving, ...dragged];
  if (mergeIntoDest) {
    dest!.items.push(...payload);
    canonicalizeSliceItemParts(dest!.items);
  } else {
    placeAtFront(ctx.work, insertAt, payload);
  }
}

async function settleSlice(ctx: Ctx, index: number): Promise<void> {
  const ws = ctx.work[index]!;
  const label = 'slice-' + String(index + 1).padStart(2, '0');
  const pulled = new Set<VerifyItem>();
  const banned = new Set<VerifyItem>();
  let knownPass = 0;
  let pullRounds = 0;
  while (ws.items.length > 0) {
    const out = await check(ctx, label, ctx.lastTree, ws.items);
    if (out.ok) {
      const counted = countedSliceLines(ctx, ws);
      if (counted > ctx.cap) {
        const spill = bundleOf(ws, [ws.items[ws.items.length - 1]!]);
        if (spill.length >= ws.items.length) {
          throw new PortError('PORT_SLICE_OVERSIZED', 'a single unit of ' + counted + ' source lines exceeds cap ' + ctx.cap + ' (' + spill.map((it) => it.key).join(', ') + '); no repair may raise the cap');
        }
        ws.items = ws.items.filter((it) => !spill.includes(it));
        placeAtFront(ctx.work, index + 1, spill);
        continue;
      }
      canonicalizeSliceItemParts(ws.items);
      for (const it of ws.items) if (it.kind === 'hunk') it.hunk!.file.landed.add(it.hunk!.id);
      ws.tree = out.tree;
      ctx.lastTree = out.tree;
      onVerifiedProgress(ctx, index);
      return;
    }
    ctx.lastDiagnostics = out.stage + '_cmd failed: ' + out.redactedTail;
    const found = namedItems(ctx, out.output, ws.items);
    const diag = found.diag;
    const pullPlan = planPulls(ctx, index, ws, diag, banned, pullRounds < MAX_PULL_ROUNDS);
    let drops = found.named.filter((it) => !pullPlan.rescued.has(it.path));
    for (const it of blameImports(ctx, ws, diag, pullPlan)) if (!drops.includes(it)) drops.push(it);
    let action: 'defer' | 'bisect_defer' = 'defer';
    if (pullPlan.pulls.length === 0 && drops.length === 0) {
      const found = await bisectCulprit(ctx, label, ctx.lastTree, ws, knownPass);
      drops = found.culprits;
      knownPass = found.knownPass;
      action = 'bisect_defer';
    }
    if (pullPlan.pulls.length > 0) {
      pullRounds += 1;
      for (const s of ctx.work.slice(index + 1)) s.items = s.items.filter((it) => !pullPlan.pulls.includes(it));
      ws.items.push(...pullPlan.pulls);
      canonicalizeSliceItemParts(ws.items);
      for (const it of pullPlan.pulls) pulled.add(it);
      ctx.summary.repairs.push({ slice: label, action: 'pull', items: pullPlan.pulls.map((it) => it.key).slice(0, 40), reason: out.stage + ' failed in ' + [...pullPlan.rescued].slice(0, 5).join(', ') });
      ctx.opts.log?.('verify: ' + label + ' repair pull ' + pullPlan.pulls.length + ' item(s)');
    }
    const cut = new Set<string>();
    for (const it of [...drops]) {
      if (cut.has(it.path) || it.kind === 'hunk' || it.lines < SPLIT_MIN_LINES || (action !== 'bisect_defer' && it.deferrals < 1)) continue;
      const made = splitIntoRegions(ctx, index, it.path);
      if (made === 0) continue;
      cut.add(it.path);
      ctx.summary.repairs.push({ slice: label, action: 'split', items: [it.path], reason: 'cut into ' + made + ' regions after ' + out.stage + ' failed' });
      ctx.opts.log?.('verify: ' + label + ' repair split ' + it.path + ' into ' + made + ' regions');
    }
    if (cut.size > 0) {
      drops = drops.filter((it) => !cut.has(it.path));
      knownPass = 0;
      spillOverflow(ctx.work, index, ctx.cap);
    }
    if (drops.length > 0) {
      const firstDrop = Math.min(...drops.map((it) => ws.items.indexOf(it)));
      knownPass = Math.min(knownPass, Math.max(0, firstDrop));
      for (const it of bundleOf(ws, drops)) if (pulled.has(it)) banned.add(it);
      deferItems(ctx, index, ws, drops, pullPlan.jumps, out.stage + ' failed in ' + [...new Set(drops.map((it) => it.path))].slice(0, 5).join(', '), action);
    }
  }
}

function assertTreeMatchesTrunk(ctx: Ctx, treeOid: string, targetPaths?: ReadonlySet<string>): void {
  const res = runGitBuffer(ctx.wt, ['ls-tree', '-r', '-z', treeOid], { timeout: 60_000 });
  if (!res.ok) throw new PortError('PORT_ADAPTER_FAILED', 'could not inspect verified tree: ' + res.stderr.trim().slice(0, 300));
  const actual = parseTreeEntriesZBuffer(res.stdoutBuf ?? Buffer.alloc(0));
  const expectedPresent = new Set<string>();
  const expectedDeleted = new Set<string>();
  for (const ws of ctx.work) {
    for (const it of ws.items) {
      if (it.kind === 'delete') expectedDeleted.add(it.path);
      else {
        expectedPresent.add(it.path);
        if (it.renamedFrom !== undefined) expectedDeleted.add(it.renamedFrom);
      }
    }
  }
  for (const p of expectedPresent) {
    if (targetPaths && !targetPaths.has(p)) continue;
    const want = ctx.trunkTree.get(p);
    const have = actual.get(p);
    if (!want || !have || have.oid !== want.oid || have.mode !== want.mode) {
      throw new PortError('PORT_USAGE', '--verify-resume plan slices do not reproduce trunk content for ' + p + '; run plan --verify without it');
    }
  }
  for (const p of expectedDeleted) {
    if (expectedPresent.has(p) || (targetPaths && !targetPaths.has(p))) continue;
    if (actual.has(p)) {
      throw new PortError('PORT_USAGE', '--verify-resume plan slices do not remove deleted path ' + p + '; run plan --verify without it');
    }
  }
}

async function runLoop(ctx: Ctx): Promise<void> {
  const baseTree = ctx.lastTree;
  let resumed = 0;
  for (const ws of ctx.work) {
    if (!ws.tree || countedSliceLines(ctx, ws) > ctx.cap || materialize(ctx, ctx.lastTree, ws.items) !== ws.tree) break;
    ctx.lastTree = ws.tree;
    resumed += 1;
  }
  if (resumed > 0) {
    const resumedPartPaths = new Set(ctx.work.slice(0, resumed).flatMap((ws) => ws.items.filter((it) => it.kind === 'part').map((it) => it.path)));
    if (resumedPartPaths.size > 0) {
      const allPartItems = ctx.work.flatMap((ws) => ws.items.filter((it) => it.kind === 'part' && resumedPartPaths.has(it.path)));
      const partTree = materialize(ctx, baseTree, allPartItems);
      assertTreeMatchesTrunk(ctx, partTree, resumedPartPaths);
    }
  }
  ctx.work.forEach((ws, i) => {
    if (i >= resumed) delete ws.tree;
  });
  ctx.frontierTree = ctx.lastTree;
  if (resumed === 0) {
    const base = await check(ctx, 'merge-base', ctx.lastTree, []);
    if (!base.ok) throw new PortError('PORT_ADAPTER_FAILED', 'commands.' + base.stage + '_cmd already fails on the merge base before any slice lands, so no slice can be judged: ' + base.redactedTail);
  } else {
    ctx.opts.log?.('verify: resumed ' + resumed + ' already verified slice(s)');
  }
  for (let i = resumed; i < ctx.work.length; i += 1) {
    if (ctx.work[i]!.items.length === 0) continue;
    await settleSlice(ctx, i);
    spillOverflow(ctx.work, i + 1, ctx.cap);
    ctx.opts.onProgress?.(snapshot(ctx));
  }
  if (ctx.parked.length > 0) {
    ctx.unrepaired.push(...ctx.parked.splice(0));
  }
  if (ctx.unrepaired.length === 0 && ctx.work.length > 0) {
    assertTreeMatchesTrunk(ctx, ctx.lastTree);
  }
}

/** Applies plan hints, then (with opts.verify) proves each slice in order and repairs the plan by moving work between slices. */
export async function postProcessPlan(plan: PlanResult, post: PlanPostContext, opts: VerifyPlanOpts): Promise<PlanResult> {
  const commands = post.loaded.config.commands;
  if (opts.verify && !commands?.verify_cmd) throw new PortError('PORT_CONFIG_INVALID', 'plan --verify needs commands.verify_cmd in .gstack/port.json');
  const hints = post.loaded.config.plan_hints;
  if (!opts.verify && !hints) return plan;
  const cap = plan.cap_source_lines;
  const info = pathLineInfo(post, plan.line_count_mode);
  const work = buildWorkSlices(plan, info);
  const hintNotes = applyPlanHints(work, hints, cap);
  const trunkTree = post.trunkTree ?? listTreeEntries(post.repoRoot, post.trunkSha);
  const rebuild = { cutMode: post.cutMode, mergeBase: post.mergeBase, trunkSha: post.trunkSha, lineMode: plan.line_count_mode };
  if (!opts.verify) {
    const slices = rebuildPlanSlices(work, rebuild);
    rebindSliceParityFiles(slices, { ...post, trunkTree });
    const missingParitySlices = computeMissingParitySlices(slices, post.loaded, isCountedSourcePath);
    markReadiness(slices);
    return { ...plan, slices, missing_parity_slices: missingParitySlices, ...(hintNotes.length > 0 ? { warnings: [...(plan.warnings ?? []), ...hintNotes] } : {}) };
  }
  const verifyWarnings = checkVerifyCommandWarnings(commands);
  for (const sw of verifyWarnings) {
    const line = formatStructuredWarning(sw);
    if (!post.loaded.warnings.includes(line)) post.loaded.warnings.push(line);
    if (!post.loaded.structuredWarnings) post.loaded.structuredWarnings = [];
    if (!post.loaded.structuredWarnings.some((x) => x.code === sw.code && x.message === sw.message)) post.loaded.structuredWarnings.push(sw);
  }
  const wtParent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-port-verify-wt-')));
  const handle = createPrivateWorktree(post.repoRoot, wtParent, post.mergeBase, 'verify');
  const unhook = registerCleanupHook(handle.cleanup);
  const ctx: Ctx = {
    post, opts, wt: handle.worktreeDir, cap, work, plan, info, trunkTree,
    lastTree: '',
    frontierTree: '',
    frontierSoloFailed: new Set(),
    parked: [],
    known: new Set(work.flatMap((s) => s.items.map((it) => it.path))),
    summary: { runs: 0, verified_slices: 0, total_slices: work.length, first_unverified_slice: null, smoke: Boolean(commands?.smoke_cmd), scope: commands?.verify_scope ?? 'all', config_sha: computeVerifyConfigSha(post.loaded, plan.line_count_mode), repairs: [], hint_notes: hintNotes, ...(verifyWarnings.length > 0 ? { warnings: verifyWarnings } : {}) },
    unrepaired: [],
    lastDiagnostics: '',
    setupSig: null,
    setupKeep: new Set(),
  };
  try {
    ctx.lastTree = git(ctx, ['rev-parse', post.mergeBase + '^{tree}']);
    await runLoop(ctx);
  } finally {
    unhook();
    handle.cleanup();
    fs.rmSync(wtParent, { recursive: true, force: true });
  }
  if (ctx.unrepaired.length > 0) {
    throw incomplete(ctx, ctx.unrepaired.length + ' item(s) pass verification in no order under cap ' + cap + ': ' + ctx.unrepaired.slice(0, 8).map((it) => it.key).join(', '));
  }
  const result = snapshot(ctx);
  if (result.verify!.first_unverified_slice) throw incomplete(ctx, 'verification ended before every slice passed');
  return result;
}
