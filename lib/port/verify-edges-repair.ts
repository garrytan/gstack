/**
 * Verification runner and targeted failure repair / bisection helpers for the `edges_cmd`
 * bottom-up planner. Kept separate from graph construction and packing so each module stays small.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expandSpecEnv } from './cmd-vars';
import { assertAdapterSucceeded, clipRedactedTail, runAdapterCommand, type AdapterRunResult } from './exec';
import { matchesAnyGlob, runGit } from './git';
import { DEFAULT_LOCKFILE_GLOBS, isCountedSourcePath } from './plan';
import { nameTokens, quotedPaths, scrubNoise, type SideLayout } from './text-cut';
import {
  PortError,
  type CommandSpec,
  type PlanResult,
  type OversizedScc,
  type PlanVerifyRepair,
  type PlanVerifySummary,
  type PortEdgeRecord,
  type SliceSpec,
  type TreeEntry,
} from './types';
import type { PlanPostContext, VerifyPlanOpts } from './verify';
import {
  applyRefinement,
  chunkSymbols,
  definitionIndex,
  mayCut,
  mentions,
  refineAtom,
  type Atom,
  type AtomFile,
} from './verify-atoms';
import { failsInVerifyScope, isExistingWorktreeFile } from './verify-items';
import { blameCulprit, looseDiagnostic, parseDiagnostics, type Diagnostic } from './verify-read';
import { gitIn, listWorktreeExtras, locate, nearest, pendingAtomsInBlock, type SliceWork } from './verify-slices';

export const DEFAULT_MAX_RUNS = 400;
const MAX_PROVIDER_FILES = 6;

export interface Prepared {
  groups: Atom[][];
  atoms: Atom[];
  tree: string;
  source: number;
  excluded: number;
}

export interface CheckOutcome {
  ok: boolean;
  stage: 'verify' | 'smoke';
  output: string;
}

export interface EdgeRun {
  post: PlanPostContext;
  opts: VerifyPlanOpts;
  plan: PlanResult;
  wt: string;
  cap: number;
  verify: boolean;
  trunkTree: ReadonlyMap<string, TreeEntry>;
  rawEdges: PortEdgeRecord[];
  byPath: Map<string, AtomFile>;
  pool: Atom[];
  done: SliceWork[];
  prior: SliceSpec[];
  lastTree: string;
  summary: PlanVerifySummary;
  setupSig: string | null;
  setupKeep: Set<string>;
  lastDiagnostics: string;
  lastChanceTree: string;
  seen: Set<string>;
  verifiedBreaks: Set<string>;
  ignoredOneWayEdges: Set<string>;
}

export function linesOf(atoms: readonly Atom[]): number {
  return atoms.reduce((sum, a) => sum + a.lines, 0);
}

export function keyOf(atom: Atom): string {
  if (atom.kind === 'delete') return 'delete:' + atom.file.path;
  if (atom.kind === 'file' || atom.level === 0) return atom.file.path;
  const first = Math.min(...atom.chunks) + 1;
  return atom.file.path + '#chunk-' + first + (atom.chunks.length > 1 ? '-' + (Math.max(...atom.chunks) + 1) : '');
}

export function unitsOf(atom: Atom): unknown[] {
  return atom.kind === 'chunks' ? atom.chunks.map((id) => atom.file.hf!.hunks[id]!) : [atom.file];
}

export function sliceNo(run: EdgeRun): number {
  return run.prior.length + run.done.length;
}

export function sliceLabel(run: EdgeRun): string {
  return 'slice-' + String(sliceNo(run) + 1).padStart(2, '0');
}

export function recordNote(run: EdgeRun, action: PlanVerifyRepair['action'], atoms: readonly Atom[], reason: string): void {
  run.summary.repairs.push({ slice: sliceLabel(run), action, items: atoms.map(keyOf).slice(0, 40), reason });
  run.opts.log?.(
    'verify: ' + sliceLabel(run) + ' ' + action + ' ' + atoms.length + ' item(s): ' + atoms.slice(0, 3).map(keyOf).join(', ') + ' (' + reason + ')',
  );
}

export function blockAtom(run: EdgeRun, atom: Atom, hit: Set<Atom>): void {
  if (hit.has(atom)) return;
  hit.add(atom);
  atom.blocks += 1;
  atom.blockedUntil = sliceNo(run) + 2 ** Math.min(atom.blocks - 1, 4);
}

async function runStage(run: EdgeRun, name: string, spec: CommandSpec, tag: string, tmp: string): Promise<AdapterRunResult> {
  const vars = { worktree: run.wt, slice: tag, tmp };
  const res = await runAdapterCommand({
    name,
    spec,
    cwd: run.wt,
    allowRepoCommands: run.opts.allowRepoCommands,
    configProvenance: run.post.loaded.trust === 'base' ? 'base' : 'candidate',
    vars,
    extraEnv: expandSpecEnv(spec, vars),
    envPassthrough: run.post.loaded.config.commands?.env_passthrough,
    timeoutMs: run.post.loaded.config.commands?.timeout_ms,
    maxOutputBytes: run.opts.maxOutputBytes,
  });
  if (res.outputCapExceeded) {
    throw new PortError('PORT_ADAPTER_OUTPUT_CAP', name + ' exceeded commands.max_output_bytes (' + run.opts.maxOutputBytes + ')');
  }
  if (res.timedOut) {
    throw new PortError('PORT_ADAPTER_TIMEOUT', name + ' timed out after ' + res.durationMs + 'ms');
  }
  if (name === 'commands.setup_cmd') assertAdapterSucceeded(name, res, run.opts.maxOutputBytes);
  return res;
}

function stageCwd(run: EdgeRun, stage: CheckOutcome['stage']): string | undefined {
  const cmds = run.post.loaded.config.commands;
  const raw = stage === 'smoke' ? cmds?.smoke_cmd?.cwd : cmds?.verify_cmd?.cwd;
  const cleaned = raw?.replace(/^\.\//, '').replace(/\/+$/, '');
  return cleaned || undefined;
}

function pathResolver(run: EdgeRun, cmdCwd?: string): (candidate: string) => string | null {
  const suffixes = new Map<string, string | null>();
  for (const p of run.byPath.keys()) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const tail = parts.slice(i).join('/');
      suffixes.set(tail, suffixes.has(tail) ? null : p);
    }
  }
  return (candidate) => {
    if (cmdCwd && candidate && !path.isAbsolute(candidate) && !candidate.split('/').includes('..')) {
      const joined = path.posix.join(cmdCwd, candidate);
      if (run.byPath.has(joined) || isExistingWorktreeFile(run.wt, joined)) return joined;
    }
    if (run.byPath.has(candidate) || isExistingWorktreeFile(run.wt, candidate)) return candidate;
    return suffixes.get(candidate) ?? null;
  };
}

export function diagnosticsInScope(run: EdgeRun, stage: CheckOutcome['stage'], output: string): Diagnostic[] {
  const all = parseDiagnostics(output, run.wt, pathResolver(run, stageCwd(run, stage)));
  if (stage === 'smoke') return all.filter((d) => run.byPath.has(d.path));
  if ((run.post.loaded.config.commands?.verify_scope ?? 'all') !== 'port_paths') return all;
  return all.filter((d) => isCountedSourcePath(d.path, run.post.loaded.config.paths));
}

function failsInScope(run: EdgeRun, stage: CheckOutcome['stage'], res: AdapterRunResult, output: string): boolean {
  if (stage === 'smoke') return true;
  const cmds = run.post.loaded.config.commands;
  const resolve = pathResolver(run, stageCwd(run, stage));
  return failsInVerifyScope({
    verifyScope: cmds?.verify_scope,
    verifyCmd: cmds?.verify_cmd,
    res,
    output,
    worktreeDir: run.wt,
    resolve,
    diagnosticPaths: parseDiagnostics(output, run.wt, resolve).map((d) => d.path),
    isCounted: (p) => isCountedSourcePath(p, run.post.loaded.config.paths),
  });
}

export async function ensureSetup(
  run: EdgeRun,
  tag: string,
  atoms: readonly Atom[],
  tmpDir?: string,
): Promise<void> {
  const setupCmd = run.post.loaded.config.commands?.setup_cmd;
  if (!setupCmd) return;
  const lockGlobs = run.post.loaded.config.paths.lockfile_globs ?? DEFAULT_LOCKFILE_GLOBS;
  const sig = [...run.done.flatMap((s) => s.atoms), ...atoms]
    .filter((a) => matchesAnyGlob(a.file.path, lockGlobs))
    .map(keyOf)
    .sort()
    .join('\n');
  if (sig === run.setupSig) return;
  const ownTmp = tmpDir ? null : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-port-setup-')));
  try {
    if (run.setupSig !== null) {
      run.setupKeep.clear();
      gitIn(run.wt, ['clean', '-fdx']);
    }
    await runStage(run, 'commands.setup_cmd', setupCmd, tag, tmpDir ?? ownTmp!);
    run.setupSig = sig;
    run.setupKeep = new Set(listWorktreeExtras(run.wt));
  } finally {
    if (ownTmp) fs.rmSync(ownTmp, { recursive: true, force: true });
  }
}

export async function runChecks(
  run: EdgeRun,
  tag: string,
  prep: Pick<Prepared, 'atoms' | 'source' | 'tree'>,
  makeIncomplete: (why: string) => PortError,
  stageMode: 'all' | 'smoke-only' = 'all',
): Promise<CheckOutcome> {
  const commands = run.post.loaded.config.commands!;
  if (run.summary.runs >= (run.opts.maxRuns ?? DEFAULT_MAX_RUNS)) {
    throw makeIncomplete('stopped after ' + run.summary.runs + ' verify runs (--max-verify-runs); the slices verified so far are kept');
  }
  run.summary.runs += 1;
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-port-verify-')));
  try {
    await ensureSetup(run, tag, prep.atoms, tmp);
    const stages: Array<[CheckOutcome['stage'], CommandSpec | undefined]> =
      stageMode === 'smoke-only'
        ? [['smoke', commands.smoke_cmd]]
        : [
            ['verify', commands.verify_cmd],
            ['smoke', commands.smoke_cmd],
          ];
    for (const [stage, spec] of stages) {
      if (!spec) continue;
      const res = await runStage(run, 'commands.' + stage + '_cmd', spec, tag, tmp);
      if (res.exitCode === 0 && !res.signalCode) continue;
      const output = res.stdoutRaw.toString('utf8') + '\n' + res.stderrRaw.toString('utf8');
      if (!failsInScope(run, stage, res, output)) continue;
      const tail = clipRedactedTail((res.stdoutRedacted + '\n' + res.stderrRedacted).trim(), 1500);
      run.lastDiagnostics = stage + '_cmd failed: ' + tail;
      const scoped = diagnosticsInScope(run, stage, output);
      run.opts.log?.(
        'verify: ' + tag + ' run ' + run.summary.runs + ' ' + stage + '=fail (' + prep.atoms.length + ' items, ' + prep.source + ' lines, ' + scoped.length + ' diagnostic(s) in ' + new Set(scoped.map((d) => d.path)).size + ' file(s))',
      );
      return { ok: false, stage, output };
    }
    if (gitIn(run.wt, ['write-tree']) !== prep.tree || !runGit(run.wt, ['diff', '--quiet']).ok) {
      const changed = runGit(run.wt, ['diff', '--name-only', prep.tree]).stdout.trim().split('\n').filter(Boolean);
      const msg =
        'verify/smoke modified tracked file(s) during check' +
        (changed.length > 0 ? ' (' + changed.slice(0, 6).join(', ') + ')' : '') +
        '; cannot certify a tree that differs from what passed';
      run.lastDiagnostics = 'verify_cmd failed: ' + clipRedactedTail(msg, 600);
      return { ok: false, stage: 'verify', output: msg };
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  run.opts.log?.('verify: ' + tag + ' run ' + run.summary.runs + ' pass (' + prep.atoms.length + ' items, ' + prep.source + ' lines)');
  return { ok: true, stage: 'verify', output: '' };
}

/**
 * Orders brand-new required bodyless member signatures added inside an existing (base-present)
 * enclosing declaration after matching body-bearing member implementations in other modified files.
 */
export function addContractImplementationOrder(pool: readonly Atom[]): void {
  const implIndex = new Map<string, Atom[]>();
  for (const a of pool) {
    if (a.kind !== 'chunks' || !a.implMembers) continue;
    for (const sym of a.implMembers) {
      if (a.file.baseNames.has(sym)) continue;
      implIndex.set(sym, [...(implIndex.get(sym) ?? []), a]);
    }
  }
  if (implIndex.size === 0) return;
  for (const a of pool) {
    if (a.kind !== 'chunks' || a.file.entry.status !== 'M') continue;
    for (const id of a.chunks) {
      const scope = a.file.scopeOf[id];
      if (!scope || !a.file.baseNames.has(scope)) continue;
      const s = chunkSymbols(a.file, id);
      for (const sym of s.signatures) {
        if (a.file.baseNames.has(sym)) continue;
        for (const impl of implIndex.get(sym) ?? []) {
          if (impl.file === a.file || !impl.file.words.has(scope)) continue;
          if (!a.needs.has(impl)) a.needs.set(impl, sym);
        }
      }
    }
  }
}

function resolvePendingForDiag(
  file: AtomFile | undefined,
  line: number,
  names: readonly string[],
  cand: ReadonlySet<Atom>,
  atomOf: ReadonlyMap<unknown, Atom>,
  byFile: ReadonlyMap<AtomFile, Atom[]>,
  layoutCache: Map<AtomFile, SideLayout | null>,
): Atom[] {
  if (!file) return [];
  const where = locate(file, line, cand, atomOf);
  if (where) return where.inCandidate ? [] : [where.atom];
  const pending = (byFile.get(file) ?? []).filter((a) => !cand.has(a));
  if (pending.length === 0) return [];
  const byDef = pending.filter((a) => names.some((n) => a.defs.has(n) || a.oldDefs.has(n)));
  if (byDef.length > 0) return byDef;
  const byCarry = pending.filter((a) => names.some((n) => a.locals.has(n) || a.oldLocals.has(n) || Boolean(a.scopes?.has(n))));
  if (byCarry.length > 0) return byCarry;
  const byBlock = pendingAtomsInBlock(file, line, pending, layoutCache);
  if (byBlock.length > 0) return byBlock;
  if (pending.length === 1) return pending;
  const near = nearest(file, line, cand, atomOf);
  return near.pending ? [near.pending] : [];
}

function buildCandMatcher(cand: ReadonlySet<Atom>): (diagNames: readonly string[], lineToks: readonly string[]) => { atoms: Atom[]; sym: string; fromDiagNames: boolean } {
  const byDef = new Map<string, Atom[]>();
  const byScope = new Map<string, Atom[]>();
  const byName = new Map<string, Atom[]>();
  const put = (map: Map<string, Atom[]>, key: string, atom: Atom): void => {
    const arr = map.get(key);
    if (!arr) map.set(key, [atom]);
    else if (!arr.includes(atom)) arr.push(atom);
  };
  for (const a of cand) {
    for (const n of new Set([...a.defs, ...a.oldDefs])) {
      put(byDef, n, a);
      put(byName, n, a);
    }
    for (const s of a.scopes ?? []) {
      put(byScope, s, a);
      put(byName, s, a);
    }
    for (const n of new Set([...a.locals, ...a.oldLocals])) put(byName, n, a);
  }
  const lookup = (tokens: readonly string[], index: ReadonlyMap<string, Atom[]>): { atoms: Atom[]; sym: string } => {
    const hit = new Set<Atom>();
    let firstSym = '';
    for (const tok of tokens) {
      const list = index.get(tok) ?? [];
      if (list.length === 0 || new Set(list.map((a) => a.file)).size > MAX_PROVIDER_FILES) continue;
      if (!firstSym) firstSym = tok;
      for (const a of list) hit.add(a);
    }
    if (hit.size === 0 || new Set([...hit].map((a) => a.file)).size > MAX_PROVIDER_FILES) return { atoms: [], sym: '' };
    return { atoms: [...hit], sym: firstSym };
  };
  return (diagNames, lineToks) => {
    for (const idx of [byDef, byScope, byName]) {
      const r = lookup(diagNames, idx);
      if (r.atoms.length > 0) return { ...r, fromDiagNames: true };
    }
    for (const idx of [byDef, byScope, byName]) {
      const r = lookup(lineToks, idx);
      if (r.atoms.length > 0) return { ...r, fromDiagNames: false };
    }
    return { atoms: [], sym: '', fromDiagNames: false };
  };
}

function reachesInSet(start: Atom, goal: Atom, scope: ReadonlySet<Atom>, edges: ReadonlyMap<Atom, ReadonlySet<Atom>>): boolean {
  const seen = new Set<Atom>([start]);
  const queue: Atom[] = [start];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    for (const next of edges.get(cur) ?? []) {
      if (next === goal) return true;
      if (!scope.has(next) || seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return false;
}

function atomMentionsDef(consumer: Atom, provider: Atom): boolean {
  if (consumer === provider || provider.defs.size === 0) return false;
  if (consumer.kind === 'chunks') {
    for (const id of consumer.chunks) {
      const toks = chunkSymbols(consumer.file, id).tokens;
      for (const d of provider.defs) if (!consumer.defs.has(d) && toks.has(d)) return true;
    }
    return false;
  }
  for (const d of provider.defs) if (consumer.file.words.has(d)) return true;
  return false;
}

/** Excludes strict providers whose dependents also failed in `targets` so cascading errors defer consumers first. */
function filterConsumersToDefer(
  targets: ReadonlySet<Atom>,
  cand: ReadonlySet<Atom>,
  edges: ReadonlyMap<Atom, ReadonlySet<Atom>>,
): Atom[] {
  if (targets.size <= 1) return [...targets];
  const dependsOn = (from: Atom, to: Atom): boolean => reachesInSet(from, to, cand, edges) || atomMentionsDef(from, to);
  const kept: Atom[] = [];
  for (const a of targets) {
    let isStrictProvider = false;
    for (const other of targets) {
      if (other === a) continue;
      if (dependsOn(other, a) && !dependsOn(a, other)) {
        isStrictProvider = true;
        break;
      }
    }
    if (!isStrictProvider) kept.push(a);
  }
  return kept.length > 0 ? kept : [...targets];
}

function hasCandDependent(atom: Atom, cand: ReadonlySet<Atom>, edges: ReadonlyMap<Atom, ReadonlySet<Atom>>): boolean {
  for (const other of cand) {
    if (other !== atom && reachesInSet(other, atom, cand, edges) && !reachesInSet(atom, other, cand, edges)) return true;
  }
  return false;
}

function linkDirectCandidateDiag(
  d: Diagnostic,
  file: AtomFile | undefined,
  atom: Atom,
  cand: ReadonlySet<Atom>,
  defsIdx: ReadonlyMap<string, Atom[]>,
  byFile: ReadonlyMap<AtomFile, Atom[]>,
  tie: (from: Atom, to: Atom, sym: string) => void,
): boolean {
  let linked = false;
  for (const name of d.names.slice(0, 12)) {
    const providers = (defsIdx.get(name) ?? []).filter((a) => !cand.has(a));
    const near = providers.filter((a) => a.file === file || (file !== undefined && mentions(file, a.file)));
    const pick = near.length > 0 ? near : new Set(providers.map((a) => a.file)).size <= MAX_PROVIDER_FILES ? providers : [];
    for (const p of pick) {
      tie(atom, p, name);
      linked = true;
    }
  }
  if (!linked && file) {
    for (const spec of quotedPaths(d.text)) {
      const want = (spec.startsWith('.') ? path.posix.normalize(path.posix.join(path.posix.dirname(d.path), spec)) : spec.replace(/^[@~]\//, '')).replace(/\.[A-Za-z0-9_]+$/, '');
      for (const [f, atoms] of byFile) {
        const have = f.path.replace(/\.[A-Za-z0-9_]+$/, '');
        if (f !== file && (have === want || have.endsWith('/' + want))) {
          for (const p of atoms.filter((a) => !cand.has(a)).slice(0, 2)) {
            tie(atom, p, '');
            linked = true;
          }
        }
      }
    }
  }
  return linked;
}

/** Targeted fallback repair when a verified slice hits an edge `edges_cmd` did not capture. */
export function learnFromFailure(
  run: EdgeRun,
  out: CheckOutcome,
  cand: ReadonlySet<Atom>,
  edges: ReadonlyMap<Atom, ReadonlySet<Atom>> = new Map(),
): { changed: boolean; wanted: Set<Atom> } {
  const atomOf = new Map<unknown, Atom>();
  const byFile = new Map<AtomFile, Atom[]>();
  for (const a of run.pool) {
    for (const u of unitsOf(a)) atomOf.set(u, a);
    byFile.set(a.file, [...(byFile.get(a.file) ?? []), a]);
  }
  const defsIdx = definitionIndex(run.pool);
  const matchCand = buildCandMatcher(cand);
  const layoutCache = new Map<AtomFile, SideLayout | null>();
  const wanted = new Set<Atom>();
  const blocked = new Set<Atom>();
  const directUnlinked = new Set<Atom>();
  const indirectDiags: Diagnostic[] = [];
  let changed = false;
  const tie = (from: Atom, to: Atom, sym: string): void => {
    if (from === to || from.needs.has(to)) return;
    from.needs.set(to, sym);
    if (from.file !== to.file) {
      const pair = from.file.path + '->' + to.file.path;
      if (run.ignoredOneWayEdges.delete(pair)) run.verifiedBreaks.add(pair);
    }
    changed = true;
  };
  const readDiagLine = (d: Diagnostic): string => {
    if (!d.path || d.line <= 0) return '';
    try {
      return fs.readFileSync(path.join(run.wt, d.path), 'utf8').split('\n')[d.line - 1] ?? '';
    } catch {
      return '';
    }
  };
  const linkToPending = (d: Diagnostic, targets: readonly Atom[], extraNames: readonly string[]): boolean => {
    let linkedAny = false;
    for (const name of new Set([...d.names.slice(0, 12), ...extraNames])) {
      const providers = (defsIdx.get(name) ?? []).filter((a) => !cand.has(a));
      if (providers.length === 0 || new Set(providers.map((a) => a.file)).size > MAX_PROVIDER_FILES) continue;
      for (const t of targets) for (const p of providers) tie(t, p, name);
      linkedAny = true;
    }
    return linkedAny;
  };
  const scoped = diagnosticsInScope(run, out.stage, out.output);
  const inner =
    out.stage === 'smoke'
      ? scoped.find((d) => {
          const f = run.byPath.get(d.path);
          return f ? locate(f, d.line, cand, atomOf)?.inCandidate : false;
        }) ?? scoped[0]
      : undefined;
  const list = inner ? [inner] : out.stage === 'smoke' ? (looseDiagnostic(out.output) ? [looseDiagnostic(out.output)!] : []) : scoped;

  // Pass 1: high-confidence diagnostics (direct candidate lines and failing pending files).
  for (const d of list) {
    const file = run.byPath.get(d.path);
    const where = file ? locate(file, d.line, cand, atomOf) : null;
    if (where?.inCandidate) {
      if (!linkDirectCandidateDiag(d, file, where.atom, cand, defsIdx, byFile, tie)) directUnlinked.add(where.atom);
      continue;
    }
    const fileHasCand = file ? (byFile.get(file) ?? []).some((a) => cand.has(a)) : false;
    const pendingTargets =
      where && !where.inCandidate
        ? [where.atom]
        : file && !fileHasCand
          ? resolvePendingForDiag(file, d.line, d.names.slice(0, 12), cand, atomOf, byFile, layoutCache)
          : [];
    if (pendingTargets.length > 0) {
      const lineToks = [...nameTokens(scrubNoise(readDiagLine(d)))].slice(0, 16);
      const matched = matchCand(d.names.slice(0, 12), lineToks);
      if (matched.atoms.length > 0) {
        for (const c of matched.atoms) {
          for (const target of pendingTargets) {
            tie(c, target, matched.sym);
            if (c.file !== target.file) run.verifiedBreaks.add(c.file.path + '->' + target.file.path);
          }
        }
      } else {
        for (const target of pendingTargets) {
          if (!wanted.has(target)) {
            wanted.add(target);
            changed = true;
          }
        }
      }
      continue;
    }
    indirectDiags.push(d);
  }
  if (directUnlinked.size > 0) {
    for (const atom of filterConsumersToDefer(directUnlinked, cand, edges)) blockAtom(run, atom, blocked);
  }

  // Pass 2: unchanged-line diagnostics in candidate or unchanged files (always link to pending; never drop valid providers on cascades).
  const pass1Acted = changed || blocked.size > 0;
  for (const d of indirectDiags) {
    const file = run.byPath.get(d.path);
    const near = file ? nearest(file, d.line, cand, atomOf) : { ours: null, pending: null };
    if (near.ours && near.pending) {
      tie(near.ours, near.pending, '');
      continue;
    }
    if (near.ours) {
      const lineToks = [...nameTokens(scrubNoise(readDiagLine(d)))].slice(0, 16);
      if (!linkToPending(d, [near.ours], lineToks) && !pass1Acted && (cand.size === 1 || !hasCandDependent(near.ours, cand, edges))) {
        blockAtom(run, near.ours, blocked);
      }
      continue;
    }
    if (d.path && d.line > 0) {
      const lineToks = [...nameTokens(scrubNoise(readDiagLine(d)))].slice(0, 16);
      const matched = matchCand(d.names.slice(0, 12), lineToks);
      if (matched.atoms.length > 0) {
        const linked = linkToPending(d, matched.atoms, lineToks);
        if (!linked && !pass1Acted && matched.fromDiagNames) {
          for (const c of filterConsumersToDefer(new Set(matched.atoms), cand, edges)) {
            if (cand.size === 1 || !hasCandDependent(c, cand, edges)) blockAtom(run, c, blocked);
          }
        }
      }
    }
  }
  if (blocked.size > 0) recordNote(run, 'defer', [...blocked], out.stage + ' failed without a pending provider');
  return { changed: changed || blocked.size > 0, wanted };
}

export async function bisectSlice(
  run: EdgeRun,
  groups: Atom[][],
  failure: CheckOutcome,
  prepare: (run: EdgeRun, groups: Atom[][]) => Prepared,
  makeIncomplete: (why: string) => PortError,
): Promise<{ culprit: Atom[]; passed: Prepared | null }> {
  let failing = failure;
  let lo = 0;
  let hi = groups.length;
  let passed: Prepared | null = null;
  const smokeBisect = failing.stage === 'smoke' && Boolean(run.post.loaded.config.commands?.smoke_cmd);
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    const prep = prepare(run, groups.slice(0, mid));
    const out = await runChecks(
      run,
      sliceLabel(run) + ' bisect ' + mid + '/' + groups.length,
      prep,
      makeIncomplete,
      smokeBisect ? 'smoke-only' : 'all',
    );
    if (out.ok) {
      lo = mid;
      if (!smokeBisect) passed = prep;
    } else {
      hi = mid;
      failing = out;
    }
  }
  if (smokeBisect && lo > 0) {
    const prep = prepare(run, groups.slice(0, lo));
    const full = await runChecks(run, sliceLabel(run) + ' bisect-certify ' + lo + '/' + groups.length, prep, makeIncomplete, 'all');
    if (full.ok) passed = prep;
  }
  const culprit = groups[hi - 1]!;
  const cand = new Set(groups.slice(0, hi).flat());
  const atomOf = new Map<unknown, Atom>();
  const byFile = new Map<AtomFile, Atom[]>();
  for (const a of run.pool) {
    for (const u of unitsOf(a)) atomOf.set(u, a);
    byFile.set(a.file, [...(byFile.get(a.file) ?? []), a]);
  }
  const layoutCache = new Map<AtomFile, SideLayout | null>();
  const found = diagnosticsInScope(run, failing.stage, failing.output);
  const blamed = blameCulprit(
    culprit,
    cand,
    run.pool,
    found,
    (d) => {
      const f = run.byPath.get(d.path);
      const targets = resolvePendingForDiag(f, d.line, d.names.slice(0, 12), cand, atomOf, byFile, layoutCache);
      for (const c of culprit) {
        for (const t of targets) {
          if (c.file !== t.file) run.verifiedBreaks.add(c.file.path + '->' + t.file.path);
        }
      }
      return targets;
    },
    MAX_PROVIDER_FILES,
  );
  const cut = new Map<Atom, Atom[]>();
  for (const a of culprit) {
    if (!mayCut(a, run.cap)) continue;
    const parts = refineAtom(a);
    if (parts) cut.set(a, parts);
  }
  if (cut.size > 0) {
    run.pool = applyRefinement(run.pool, cut);
    recordNote(run, 'split', [...cut.keys()], 'bisected as failing unit; cut into finer pieces');
  } else {
    const hit = new Set<Atom>();
    for (const a of culprit) blockAtom(run, a, hit);
    recordNote(
      run,
      'bisect_defer',
      culprit,
      blamed > 0 ? 'bisected culprit waits for ' + blamed + ' pending item(s)' : 'bisected culprit waits for later slice',
    );
  }
  return { culprit, passed };
}

function pickRealCycleEdge(
  g: readonly Atom[],
  edges: ReadonlyMap<Atom, ReadonlySet<Atom>> | undefined,
  exactPairs: ReadonlySet<string> | undefined,
): { from: string; to: string } {
  const members = [...new Set(g.map(keyOf))].sort();
  const fallback = { from: members[0] ?? 'unknown', to: members[1] ?? members[0] ?? 'unknown' };
  if (!edges || g.length < 2) return fallback;
  const inside = new Set(g);
  const distinct: Array<{ from: string; to: string; exact: boolean; crossFile: boolean; lines: number }> = [];
  const sameKey: Array<{ from: string; to: string }> = [];
  for (const u of g) {
    const uKey = keyOf(u);
    for (const v of edges.get(u) ?? []) {
      if (v === u || !inside.has(v)) continue;
      const vKey = keyOf(v);
      if (uKey !== vKey) {
        distinct.push({ from: uKey, to: vKey, exact: Boolean(exactPairs?.has(u.id + ':' + v.id)), crossFile: u.file !== v.file, lines: u.lines });
      } else {
        sameKey.push({ from: uKey, to: vKey });
      }
    }
  }
  if (distinct.length > 0) {
    distinct.sort(
      (a, b) =>
        Number(b.exact) - Number(a.exact) ||
        Number(b.crossFile) - Number(a.crossFile) ||
        a.lines - b.lines ||
        a.from.localeCompare(b.from) ||
        a.to.localeCompare(b.to),
    );
    return { from: distinct[0]!.from, to: distinct[0]!.to };
  }
  return sameKey[0] ?? fallback;
}

/** Formats oversized SCCs using only real existing directed edges from `edges` in each `cycle_break` hint. */
export function toOversizedSccs(
  groups: readonly Atom[][],
  cap: number,
  edges?: ReadonlyMap<Atom, ReadonlySet<Atom>>,
  exactPairs?: ReadonlySet<string>,
): OversizedScc[] {
  return groups.map((g) => {
    const members = [...new Set(g.map(keyOf))].sort();
    const { from, to } = pickRealCycleEdge(g, edges, exactPairs);
    return {
      members,
      source_lines: linesOf(g),
      cap_source_lines: cap,
      cycle_break: {
        from,
        to,
        suggestion: 'split or decouple the exact-edge cycle so each slice fits within cap ' + cap,
      },
    };
  });
}
