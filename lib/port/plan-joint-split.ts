import { applyPatch } from 'diff';
import { DEFAULT_MAX_BLOB_BYTES, readTextBlobsBounded, resolveTsSpecifier, stripCodeComments } from './name-deps';
import { classifyTsSymbolImportEdge, extractTsNamedImports } from './name-deps-match';
import type { ChangedSymbolInfo } from './name-deps-symbols';
import {
  buildGitUnifiedPatch,
  collectDeclaredNames,
  findMovedDeclarationEdits,
  computeGitBlobOid,
  countTextLines,
  decomposeFileEdits,
  isBalancedDelimiters,
  measureDiffPartLines,
  parsePatchRanges,
  renderDecomposedFile,
  type AtomicEditItem,
  type DecomposedFile,
} from './plan-hunk-parse';
import { tarjanScc } from './plan-scc';
import type { GitDiffEntry, LineCountMode, SliceFilePart, SliceUnit } from './types';

const TS_JS_EXT_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/i;

interface JointNode {
  key: string;
  file: string | null;
  unitId: string;
  editIds: number[];
  lines: number;
  refs: Set<string>;
  text: string;
  declaredName?: string;
  removedLocals?: string[];
}

interface JointBinding {
  local: string;
  imported: string;
  target: string;
  isNamespace: boolean;
}

interface JointFile {
  path: string;
  unitId: string;
  entry: GitDiffEntry;
  isNewFile: boolean;
  baseText: string;
  trunkText: string;
  decomposed: DecomposedFile;
  nodes: JointNode[];
  res?: JointNode;
  lazyImports: AtomicEditItem[];
  exportProviders: Map<string, string[]>;
  memberProviders: Map<string, string[]>;
  newDeclared: Map<string, string[]>;
  resOldDeclared: Set<string>;
  moveMates: Map<string, Set<string>>;
  bindings: JointBinding[];
  starTargets: string[];
  resNewBound: Set<string>;
  importBinders: Map<string, string[]>;
  importRemovers: Map<string, string[]>;
  removedPairs: Array<{ target: string | null; imported: string; key: string }>;
}

export interface JointSplitContext {
  repoRoot: string;
  units: Map<string, SliceUnit>;
  hardEdges: Map<string, Set<string>>;
  softEdges: Map<string, Set<string>>;
  entryByPath: ReadonlyMap<string, GitDiffEntry>;
  fileHardEdges: ReadonlyMap<string, Set<string>>;
  changedExportsByFile: ReadonlyMap<string, Map<string, ChangedSymbolInfo>>;
  removedExportsByFile?: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
  newFiles: ReadonlySet<string>;
  treePaths: ReadonlySet<string>;
  basePaths?: ReadonlySet<string>;
  fileToUnitId: Map<string, string>;
  unsplittableUnitIds: ReadonlySet<string>;
  cap: number;
  lineMode: LineCountMode;
}

interface JointGraph {
  files: Map<string, JointFile>;
  wholeByFile: Map<string, string>;
  nodes: Map<string, JointNode>;
  memberProviders: Map<string, Array<{ file: string; key: string }>>;
}

function editCost(ed: AtomicEditItem, lineMode: LineCountMode): number {
  const added = countTextLines(ed.newText);
  return lineMode === 'added' ? added : added + countTextLines(ed.oldText);
}

function exportedNamesOfTopEdit(ed: AtomicEditItem): string[] | null {
  const clean = stripCodeComments(ed.newText, 'ts').trim();
  if (!/^export\b/.test(clean)) return [];
  if (/^export\s+default\b/.test(clean)) return ['default'];
  if (/^export\s*\*/.test(clean)) return null;
  const list = /^export\s+(?:type\s+)?\{([^}]*)\}/.exec(clean);
  if (list) {
    const names: string[] = [];
    for (const raw of list[1]!.split(',')) {
      const name = raw.replace(/^\s*type\s+/, '').trim().split(/\s+as\s+/).pop()?.trim();
      if (name) names.push(name);
    }
    return names;
  }
  return ed.declaredName ? [ed.declaredName] : null;
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const arr = map.get(key);
  if (arr) arr.push(value);
  else map.set(key, [value]);
}

function importLocalNames(cleanSource: string): Set<string> {
  const names = new Set<string>();
  for (const imp of extractTsNamedImports(cleanSource)) {
    if (imp.isReExport) continue;
    for (const b of imp.bindings) names.add(b.localName);
    if (imp.isDefault && imp.defaultLocal) names.add(imp.defaultLocal);
    if (imp.isNamespace && imp.namespaceAlias) names.add(imp.namespaceAlias);
  }
  return names;
}

function collectSccBindings(
  cleanSource: string,
  filePath: string,
  sccFiles: ReadonlySet<string>,
  treePaths: ReadonlySet<string>,
): { bindings: JointBinding[]; starTargets: string[] } {
  const bindings: JointBinding[] = [];
  const starTargets: string[] = [];
  for (const imp of extractTsNamedImports(cleanSource)) {
    const target = resolveTsSpecifier(filePath, imp.specifier, treePaths);
    if (!target || target === filePath || !sccFiles.has(target)) continue;
    for (const b of imp.bindings) {
      bindings.push({ local: b.localName, imported: b.imported, target, isNamespace: false });
    }
    if (imp.isDefault && imp.defaultLocal) bindings.push({ local: imp.defaultLocal, imported: 'default', target, isNamespace: false });
    if (imp.isNamespace && imp.namespaceAlias) bindings.push({ local: imp.namespaceAlias, imported: '*', target, isNamespace: true });
    else if (imp.isNamespace || (imp.isReExport && imp.bindings.length === 0)) starTargets.push(target);
  }
  return { bindings, starTargets };
}

const IMPORT_STMT_RE = /(?<=^|[;}\n])\s*import\s+(?:(?:type\s+)?[^;=()'"]+?\s+from\s+)?['"][^'"]+['"]\s*;?/g;

function importPairs(cleanZone: string): Map<string, { specifier: string; imported: string; local: string }> {
  const pairs = new Map<string, { specifier: string; imported: string; local: string }>();
  for (const imp of extractTsNamedImports(cleanZone)) {
    if (imp.isReExport) continue;
    const put = (imported: string, local: string) => pairs.set(imp.specifier + '\u0000' + imported + '\u0000' + local, { specifier: imp.specifier, imported, local });
    for (const b of imp.bindings) put(b.imported, b.localName);
    if (imp.isDefault && imp.defaultLocal) put('default', imp.defaultLocal);
    if (imp.isNamespace && imp.namespaceAlias) put('*', imp.namespaceAlias);
  }
  return pairs;
}

function splitImportEditNodes(ctx: JointSplitContext, jf: JointFile, candidates: readonly AtomicEditItem[], pad: (n: number) => string): Set<number> {
  const segments = jf.decomposed.segments;
  let zoneEnd = -1;
  segments.forEach((seg, i) => {
    const texts = seg.kind === 'anchor' ? [seg.text] : [seg.edit.oldText, seg.edit.newText];
    if (texts.some((t) => /^\s*(?:import\b[^(]|\}\s*from\s+['"])/m.test(t))) zoneEnd = i;
  });
  const taken = new Set<number>();
  if (zoneEnd < 0) return taken;
  const zone = segments.slice(0, zoneEnd + 1);
  const render = (id: number) =>
    stripCodeComments(zone.map((seg) => (seg.kind === 'anchor' ? seg.text : seg.edit.id === id ? seg.edit.newText : seg.edit.oldText)).join(''), 'ts');
  const rest = (clean: string) => clean.replace(IMPORT_STMT_RE, '').replace(/\s+/g, ' ');
  const baseZone = render(-1);
  const baseRest = rest(baseZone);
  const basePairs = importPairs(baseZone);
  const inZone = new Set(zone.flatMap((seg) => (seg.kind === 'edit' ? [seg.edit.id] : [])));
  for (const ed of candidates) {
    if (!inZone.has(ed.id) || ed.startBrace > 1 || ed.startInClass) continue;
    const toggled = render(ed.id);
    if (rest(toggled) !== baseRest) continue;
    const pairs = importPairs(toggled);
    const key = jf.path + '\u0000' + pad(ed.id);
    const node: JointNode = { key, file: jf.path, unitId: jf.unitId, editIds: [ed.id], lines: editCost(ed, ctx.lineMode), refs: new Set(), text: '', removedLocals: [] };
    for (const [k, p] of pairs) {
      if (basePairs.has(k)) continue;
      node.refs.add(p.local);
      pushTo(jf.importBinders, p.local, key);
    }
    for (const [k, p] of basePairs) {
      if (pairs.has(k)) continue;
      node.removedLocals!.push(p.local);
      pushTo(jf.importRemovers, p.local, key);
      jf.removedPairs.push({ target: resolveTsSpecifier(jf.path, p.specifier, ctx.basePaths ?? ctx.treePaths), imported: p.imported, key });
    }
    jf.nodes.push(node);
    taken.add(ed.id);
  }
  return taken;
}

function buildJointFile(
  ctx: JointSplitContext,
  unitId: string,
  entry: GitDiffEntry,
  sccFiles: ReadonlySet<string>,
): JointFile | null {
  if (entry.status === 'D' || entry.status.startsWith('R') || entry.binary || entry.symlink) return null;
  if (/[\r\n\t"\\]/.test(entry.path) || !TS_JS_EXT_RE.test(entry.path)) return null;
  const isNewFile = entry.status === 'A' || /^0+$/.test(entry.oldOid);
  const isRegMode = (m: string) => m === '100644' || m === '100755';
  if (!isRegMode(entry.newMode) || (!isNewFile && !isRegMode(entry.oldMode))) return null;
  const blobs = readTextBlobsBounded(ctx.repoRoot, isNewFile ? [entry.newOid] : [entry.oldOid, entry.newOid], DEFAULT_MAX_BLOB_BYTES);
  const trunkText = blobs.get(entry.newOid);
  const baseText = isNewFile ? '' : blobs.get(entry.oldOid);
  if (trunkText === undefined || baseText === undefined) return null;
  const decomposed = decomposeFileEdits(baseText, trunkText, isNewFile, 'ts', entry.path, ctx.treePaths);
  if (!decomposed || decomposed.edits.length === 0) return null;
  if (renderDecomposedFile(decomposed, new Set()) !== baseText) return null;
  if (renderDecomposedFile(decomposed, new Set(decomposed.edits.map((e) => e.id))) !== trunkText) return null;

  const path = entry.path;
  const pad = (n: number) => String(n).padStart(6, '0');
  const baseDeclared = new Set(collectDeclaredNames(baseText, 'ts'));
  const trunkClean = stripCodeComments(trunkText, 'ts');
  const jf: JointFile = {
    path, unitId, entry, isNewFile, baseText, trunkText, decomposed,
    nodes: [], lazyImports: [], exportProviders: new Map(), memberProviders: new Map(),
    newDeclared: new Map(), resOldDeclared: new Set(), moveMates: new Map(), resNewBound: new Set(),
    importBinders: new Map(), importRemovers: new Map(), removedPairs: [],
    ...collectSccBindings(trunkClean, path, sccFiles, ctx.treePaths),
  };
  const resEdits: AtomicEditItem[] = [];
  const usedLocals = new Set<string>();
  for (const ed of decomposed.edits) {
    if (!ed.isImport) for (const ident of ed.referencedIdents) usedLocals.add(ident);
  }
  for (const ed of decomposed.edits) {
    const peelable = ed.peelableByStructure && !ed.isShell;
    if (peelable && ed.isImport && !ed.isSideEffectImport && ed.boundNames.some((n) => usedLocals.has(n))) {
      jf.lazyImports.push(ed);
      continue;
    }
    const exported = peelable && !ed.isImport ? (ed.atTopLevel ? exportedNamesOfTopEdit(ed) : []) : null;
    if (!exported) {
      resEdits.push(ed);
      continue;
    }
    const node: JointNode = {
      key: path + '\u0000' + pad(ed.id), file: path, unitId, editIds: [ed.id], lines: editCost(ed, ctx.lineMode),
      refs: ed.referencedIdents, text: stripCodeComments(ed.newText, 'ts'), declaredName: ed.declaredName,
    };
    jf.nodes.push(node);
    for (const name of exported) pushTo(jf.exportProviders, name, node.key);
    if (ed.declaredName) {
      if (!baseDeclared.has(ed.declaredName)) pushTo(jf.newDeclared, ed.declaredName, node.key);
      if (!ed.atTopLevel && !/^\s*(?:private\b|#)/.test(node.text)) pushTo(jf.memberProviders, ed.declaredName, node.key);
    }
  }
  const importOnly = splitImportEditNodes(ctx, jf, resEdits, pad);
  const movedLazy = jf.lazyImports.filter((e) => e.boundNames.some((n) => jf.importRemovers.has(n)));
  for (const id of splitImportEditNodes(ctx, jf, movedLazy, pad)) importOnly.add(id);
  jf.lazyImports = jf.lazyImports.filter((e) => !importOnly.has(e.id));
  for (let i = resEdits.length - 1; i >= 0; i--) if (importOnly.has(resEdits[i]!.id)) resEdits.splice(i, 1);
  if (resEdits.length > 0) {
    const refs = new Set<string>();
    const res: JointNode = {
      key: path + '\u0000' + pad(0), file: path, unitId, editIds: resEdits.map((e) => e.id),
      lines: resEdits.reduce((s, e) => s + editCost(e, ctx.lineMode), 0), refs,
      text: stripCodeComments(resEdits.map((e) => e.newText).join('\n'), 'ts'),
    };
    for (const ed of resEdits) {
      for (const ident of ed.referencedIdents) refs.add(ident);
      for (const b of ed.boundNames) refs.add(b);
      for (const name of collectDeclaredNames(ed.newText, 'ts', ed.startBrace, ed.startInClass)) pushTo(jf.newDeclared, name, res.key);
      for (const name of collectDeclaredNames(ed.oldText, 'ts', ed.startBrace, ed.startInClass)) jf.resOldDeclared.add(name);
    }
    jf.res = res;
    jf.nodes.unshift(res);
    const baseBound = importLocalNames(stripCodeComments(baseText, 'ts'));
    const lazyBound = new Set(jf.lazyImports.flatMap((e) => e.boundNames));
    for (const name of importLocalNames(trunkClean)) {
      if (!baseBound.has(name) && !lazyBound.has(name) && !jf.importBinders.has(name)) jf.resNewBound.add(name);
    }
  }
  linkMovedDeclarations(jf);
  return jf;
}

function linkMovedDeclarations(jf: JointFile): void {
  const keyOfEdit = new Map<number, string>();
  for (const n of jf.nodes) for (const id of n.editIds) keyOfEdit.set(id, n.key);
  for (const [id, mates] of findMovedDeclarationEdits(jf.decomposed.edits)) {
    const from = keyOfEdit.get(id);
    if (!from) continue;
    for (const mate of mates) {
      const to = keyOfEdit.get(mate);
      if (to && to !== from) jf.moveMates.set(from, (jf.moveMates.get(from) ?? new Set()).add(to));
    }
  }
}

function resolveProvider(
  ctx: JointSplitContext,
  graph: JointGraph,
  target: string,
  imported: string,
  node: JointNode,
  local: string,
): string[] {
  const info = ctx.changedExportsByFile.get(target)?.get(imported);
  const whole = graph.wholeByFile.get(target);
  if (whole) return info || ctx.newFiles.has(target) ? [whole] : [];
  const jf = graph.files.get(target);
  if (!jf) return [];
  const providers = jf.exportProviders.get(imported);
  if (providers && providers.length > 0) return providers;
  const fallback = () => (jf.res ? [jf.res.key] : jf.nodes.map((n) => n.key));
  if (!info) return ctx.newFiles.has(target) ? fallback() : [];
  if (info.change === 'added') return fallback();
  const members = [...info.addedMembers, ...info.changedMembers, ...info.unionHardMembers].filter((m) => node.refs.has(m));
  if (members.some((m) => !graph.memberProviders.has(m))) return fallback();
  if (members.length === 0 && classifyTsSymbolImportEdge(node.text, local, info, false) === 'hard') return fallback();
  return [];
}

function allKeysOfFile(graph: JointGraph, file: string): string[] {
  const whole = graph.wholeByFile.get(file);
  if (whole) return [whole];
  return graph.files.get(file)?.nodes.map((n) => n.key) ?? [];
}

function collectNodeDeps(ctx: JointSplitContext, graph: JointGraph, jf: JointFile, node: JointNode): Set<string> {
  const deps = new Set<string>();
  const add = (keys: Iterable<string>) => {
    for (const k of keys) if (k !== node.key) deps.add(k);
  };
  const isRes = node === jf.res;
  for (const local of node.removedLocals ?? []) {
    if (jf.res) deps.add(jf.res.key);
    add(jf.importBinders.get(local) ?? []);
  }
  for (const ident of node.refs) {
    add(jf.newDeclared.get(ident) ?? []);
    add(jf.importBinders.get(ident) ?? []);
    if (node.removedLocals) add(jf.importRemovers.get(ident) ?? []);
    if (!isRes && jf.res && jf.resNewBound.has(ident)) deps.add(jf.res.key);
    for (const p of graph.memberProviders.get(ident) ?? []) {
      if (p.file === jf.path) continue;
      if (node.declaredName === ident && !new RegExp('\\.\\s*' + ident.replace(/\$/g, '\\$') + '(?![A-Za-z0-9_$])').test(node.text)) continue;
      deps.add(p.key);
    }
  }
  add(jf.moveMates.get(node.key) ?? []);
  if (!isRes && jf.res && (jf.isNewFile || (node.declaredName && jf.resOldDeclared.has(node.declaredName)))) deps.add(jf.res.key);
  if (node.declaredName && !isRes) {
    for (const other of jf.nodes) {
      if (other !== node && other !== jf.res && other.declaredName === node.declaredName) deps.add(other.key);
    }
  }
  for (const b of jf.bindings) {
    if (!node.refs.has(b.local)) continue;
    if (!b.isNamespace) {
      add(resolveProvider(ctx, graph, b.target, b.imported, node, b.local));
      continue;
    }
    if (node.removedLocals && ctx.newFiles.has(b.target)) add(allKeysOfFile(graph, b.target));
    const nsRe = new RegExp('(?<![A-Za-z0-9_$])' + b.local.replace(/\$/g, '\\$') + '\\s*\\??\\.\\s*([A-Za-z_$][A-Za-z0-9_$]*)', 'g');
    for (const m of node.text.matchAll(nsRe)) add(resolveProvider(ctx, graph, b.target, m[1]!, node, b.local + '.' + m[1]!));
  }
  for (const imp of jf.lazyImports) {
    if (!imp.importTarget || !imp.boundNames.some((n) => node.refs.has(n))) continue;
    for (const b of jf.bindings) {
      if (b.target === imp.importTarget && imp.boundNames.includes(b.local) && !b.isNamespace) {
        add(resolveProvider(ctx, graph, b.target, b.imported, node, b.local));
      }
    }
  }
  const specRe = /(?:(?:^|[;\n])\s*import\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
  const loose = [...node.text.matchAll(specRe)].map((m) => resolveTsSpecifier(jf.path, m[1]!, ctx.treePaths));
  if (/(?:^|[;\n])\s*export\s*\*/.test(node.text)) loose.push(...jf.starTargets);
  for (const target of loose) {
    if (target && target !== jf.path && (ctx.newFiles.has(target) || ctx.changedExportsByFile.has(target))) add(allKeysOfFile(graph, target));
  }
  const required = new Set<string>();
  for (const info of ctx.changedExportsByFile.get(jf.path)?.values() ?? []) {
    for (const m of info.addedRequiredMembers) {
      if (isRes ? node.refs.has(m) && !jf.memberProviders.has(m) : node.declaredName === m) required.add(m);
    }
  }
  if (required.size > 0) {
    for (const implFile of ctx.fileHardEdges.get(jf.path) ?? []) {
      if (implFile === jf.path) continue;
      const whole = graph.wholeByFile.get(implFile);
      if (whole) deps.add(whole);
      const impl = graph.files.get(implFile);
      if (!impl) continue;
      for (const m of required) {
        const provs = impl.memberProviders.get(m) ?? [];
        if (provs.length > 0) add(provs);
        else if (impl.res?.refs.has(m)) deps.add(impl.res.key);
      }
    }
  }
  if (isRes) {
    for (const target of ctx.fileHardEdges.get(jf.path) ?? []) {
      const other = target === jf.path ? undefined : graph.files.get(target);
      if (other?.res) deps.add(other.res.key);
    }
    for (const [importer, names] of ctx.removedExportsByFile?.get(jf.path) ?? []) {
      if (importer === jf.path || names.size === 0) continue;
      const other = graph.files.get(importer);
      const removers = (other?.removedPairs ?? []).filter((rp) => rp.target === jf.path && names.has(rp.imported)).map((rp) => rp.key);
      add(removers.length > 0 ? removers : other?.res ? [other.res.key] : allKeysOfFile(graph, importer));
    }
  }
  return deps;
}

function buildJointGraph(ctx: JointSplitContext, comp: readonly string[]): { graph: JointGraph; deps: Map<string, Set<string>> } | null {
  const sccFiles = new Set<string>();
  for (const uid of comp) for (const f of ctx.units.get(uid)?.files ?? []) sccFiles.add(f);
  const graph: JointGraph = { files: new Map(), wholeByFile: new Map(), nodes: new Map(), memberProviders: new Map() };
  const wholeUnits: string[] = [];
  for (const uid of comp) {
    const unit = ctx.units.get(uid);
    if (!unit) return null;
    const entry = unit.files.length === 1 && unit.deleted_files.length === 0 ? ctx.entryByPath.get(unit.files[0]!) : undefined;
    const jf = entry && !ctx.unsplittableUnitIds.has(uid) && !unit.file_parts?.length ? buildJointFile(ctx, uid, entry, sccFiles) : null;
    if (jf) {
      graph.files.set(jf.path, jf);
      for (const n of jf.nodes) graph.nodes.set(n.key, n);
      for (const [name, keys] of jf.memberProviders) for (const key of keys) pushTo(graph.memberProviders, name, { file: jf.path, key });
      continue;
    }
    const key = 'unit\u0000' + uid;
    wholeUnits.push(uid);
    graph.nodes.set(key, { key, file: null, unitId: uid, editIds: [], lines: unit.source_lines, refs: new Set(), text: '' });
    for (const f of unit.files) {
      graph.wholeByFile.set(f, key);
      for (const info of ctx.changedExportsByFile.get(f)?.values() ?? []) {
        for (const m of [...info.addedMembers, ...info.changedMembers]) pushTo(graph.memberProviders, m, { file: f, key });
      }
    }
  }
  if (graph.nodes.size < 2 || graph.files.size === 0) return null;
  const deps = new Map<string, Set<string>>();
  for (const jf of graph.files.values()) {
    for (const node of jf.nodes) deps.set(node.key, collectNodeDeps(ctx, graph, jf, node));
  }
  const compSet = new Set(comp);
  for (const uid of wholeUnits) {
    const key = 'unit\u0000' + uid;
    const d = new Set<string>();
    for (const f of ctx.units.get(uid)!.files) {
      for (const target of ctx.fileHardEdges.get(f) ?? []) {
        if (sccFiles.has(target)) for (const k of allKeysOfFile(graph, target)) if (k !== key) d.add(k);
      }
    }
    for (const dep of ctx.hardEdges.get(uid) ?? []) {
      if (!compSet.has(dep) || dep === uid) continue;
      for (const f of ctx.units.get(dep)?.files ?? []) for (const k of allKeysOfFile(graph, f)) if (k !== key) d.add(k);
    }
    deps.set(key, d);
  }
  return { graph, deps };
}

function orderNodeGroups(nodes: readonly string[], deps: Map<string, Set<string>>): string[][] {
  const sccs = tarjanScc([...nodes], deps);
  const sccOf = new Map<string, number>();
  sccs.forEach((comp, i) => comp.forEach((n) => sccOf.set(n, i)));
  const pending = sccs.map(() => 0);
  const dependents = sccs.map(() => new Set<number>());
  sccs.forEach((comp, i) => {
    for (const n of comp) {
      for (const d of deps.get(n) ?? []) {
        const j = sccOf.get(d);
        if (j !== undefined && j !== i && !dependents[j]!.has(i)) {
          dependents[j]!.add(i);
          pending[i]!++;
        }
      }
    }
  });
  const ready = sccs.map((_, i) => i).filter((i) => pending[i] === 0).sort((a, b) => (sccs[a]![0]! < sccs[b]![0]! ? 1 : -1));
  const out: string[][] = [];
  while (ready.length > 0) {
    const cur = ready.pop()!;
    out.push(sccs[cur]!);
    const released = [...dependents[cur]!].filter((i) => --pending[i]! === 0);
    if (released.length > 0) {
      ready.push(...released);
      ready.sort((a, b) => (sccs[a]![0]! < sccs[b]![0]! ? 1 : -1));
    }
  }
  return out;
}

interface JointBatch {
  parts: Array<{ file: JointFile; part: SliceFilePart }>;
  wholeUnitIds: string[];
  lines: number;
}

function renderJointBatches(ctx: JointSplitContext, graph: JointGraph, groups: readonly string[][], target: number): JointBatch[] | null {
  const packed: JointNode[][] = [];
  let cur: JointNode[] = [];
  let curLines = 0;
  for (const group of groups) {
    const groupNodes = group.map((k) => graph.nodes.get(k)!);
    const lines = groupNodes.reduce((s, n) => s + n.lines, 0);
    if (lines > target) return null;
    if (cur.length > 0 && curLines + lines > target) {
      packed.push(cur);
      cur = [];
      curLines = 0;
    }
    cur.push(...groupNodes);
    curLines += lines;
  }
  if (cur.length > 0) packed.push(cur);
  if (packed.length < 2) return null;

  const lastBatchOf = new Map<string, number>();
  packed.forEach((nodes, i) => nodes.forEach((n) => { if (n.file) lastBatchOf.set(n.file, i); }));
  const state = new Map<string, { ids: Set<number>; text: string; count: number }>();
  const batches: JointBatch[] = [];
  for (let i = 0; i < packed.length; i++) {
    const batch: JointBatch = { parts: [], wholeUnitIds: [], lines: 0 };
    const touched = new Map<string, JointNode[]>();
    for (const n of packed[i]!) {
      if (n.file) pushTo(touched, n.file, n);
      else {
        batch.wholeUnitIds.push(n.unitId);
        batch.lines += n.lines;
      }
    }
    for (const [file, nodes] of [...touched].sort((a, b) => a[0].localeCompare(b[0]))) {
      const jf = graph.files.get(file)!;
      const prev = state.get(file) ?? { ids: new Set<number>(), text: jf.baseText, count: 0 };
      const isFinal = lastBatchOf.get(file) === i;
      const ids = new Set(prev.ids);
      const used = new Set<string>();
      for (const n of nodes) {
        for (const id of n.editIds) ids.add(id);
        for (const ident of n.refs) used.add(ident);
      }
      for (const imp of jf.lazyImports) if (imp.boundNames.some((b) => used.has(b))) ids.add(imp.id);
      if (isFinal) for (const ed of jf.decomposed.edits) ids.add(ed.id);
      const nextText = renderDecomposedFile(jf.decomposed, ids);
      if (isFinal ? nextText !== jf.trunkText : nextText === jf.trunkText) return null;
      if (nextText === prev.text) return null;
      if (isBalancedDelimiters(jf.trunkText, 'ts') && !isBalancedDelimiters(nextText, 'ts')) return null;
      const lines = measureDiffPartLines(prev.text, nextText, ctx.lineMode);
      const first = prev.count === 0;
      const patch = buildGitUnifiedPatch(file, jf.isNewFile && first, prev.text, nextText,
        first ? { oldMode: jf.entry.oldMode, newMode: jf.entry.newMode } : { newMode: jf.entry.newMode });
      if (lines <= 0 || applyPatch(prev.text, patch) !== nextText) return null;
      const oid = computeGitBlobOid(nextText, jf.entry.newOid.length);
      if (isFinal && oid && oid !== jf.entry.newOid) return null;
      const members: string[] = [];
      for (const ed of jf.decomposed.edits) {
        if (ids.has(ed.id) && !prev.ids.has(ed.id) && ed.declaredName && !members.includes(ed.declaredName)) members.push(ed.declaredName);
      }
      batch.parts.push({
        file: jf,
        part: {
          path: file, part_id: file + '#' + (isFinal ? 'part-final' : 'part-' + String(prev.count + 1)), part_index: prev.count + 1,
          total_parts: 0, lines, members, ranges: parsePatchRanges(patch), patch,
          ...(oid ? { expected_blob_oid: oid } : {}), expected_mode: jf.entry.newMode,
        },
      });
      batch.lines += lines;
      state.set(file, { ids, text: nextText, count: prev.count + 1 });
    }
    batches.push(batch);
  }
  for (const b of batches) {
    for (const p of b.parts) p.part.total_parts = state.get(p.part.path)!.count;
    // A file that lands in one piece stays a whole-file unit.
    for (const p of b.parts.filter((x) => x.part.total_parts === 1)) {
      b.wholeUnitIds.push(p.file.unitId);
      b.lines += (ctx.units.get(p.file.unitId)?.source_lines ?? p.part.lines) - p.part.lines;
    }
    b.parts = b.parts.filter((x) => x.part.total_parts > 1);
  }
  return batches;
}

function applyJointBatches(ctx: JointSplitContext, comp: readonly string[], batches: readonly JointBatch[]): void {
  const { units, hardEdges, softEdges, fileToUnitId } = ctx;
  const compSet = new Set(comp);
  const outsideHard = new Set<string>();
  const outsideSoft = new Set<string>();
  for (const uid of comp) {
    for (const d of hardEdges.get(uid) ?? []) if (!compSet.has(d)) outsideHard.add(d);
    for (const d of softEdges.get(uid) ?? []) if (!compSet.has(d)) outsideSoft.add(d);
  }
  const finalUnitOf = new Map<string, string>();
  const batchUnitIds: string[][] = [];
  for (const batch of batches) {
    const ids = [...batch.wholeUnitIds];
    for (const { file, part } of batch.parts) {
      const origUnit = units.get(file.unitId)!;
      const strictSuffix = file.unitId.endsWith(':strict') ? ':strict' : '';
      const prefix = strictSuffix ? file.unitId.slice(0, -strictSuffix.length) : file.unitId;
      const isFinal = part.part_index === part.total_parts;
      const pid = prefix + (isFinal ? '#part-final' : '#part-' + String(part.part_index)) + strictSuffix;
      units.set(pid, {
        id: pid, files: [], file_parts: [part], deleted_files: [], source_lines: part.lines, excluded_lines: 0,
        strict: origUnit.strict, strict_reasons: [...origUnit.strict_reasons], depends_on: [],
        parity_files: isFinal ? [...origUnit.parity_files] : [],
      });
      if (isFinal) {
        finalUnitOf.set(file.unitId, pid);
        fileToUnitId.set(file.path, pid);
      }
      ids.push(pid);
    }
    batchUnitIds.push(ids.sort());
  }
  for (const uid of comp) {
    if (finalUnitOf.has(uid)) {
      units.delete(uid);
      hardEdges.delete(uid);
      softEdges.delete(uid);
    } else {
      hardEdges.set(uid, new Set());
      softEdges.set(uid, new Set());
    }
  }
  batchUnitIds.forEach((ids, i) => {
    ids.forEach((id, j) => {
      const hard = hardEdges.get(id) ?? new Set<string>();
      hardEdges.set(id, hard);
      if (!softEdges.has(id)) softEdges.set(id, new Set());
      if (ids.length > 1) hard.add(ids[(j + 1) % ids.length]!);
    });
    const head = hardEdges.get(ids[0]!)!;
    if (i > 0) head.add(batchUnitIds[i - 1]![0]!);
    else {
      for (const d of outsideHard) head.add(d);
      for (const d of outsideSoft) if (!head.has(d)) softEdges.get(ids[0]!)!.add(d);
    }
  });
  for (const edges of [hardEdges, softEdges]) {
    for (const [u, deps] of edges) {
      for (const [orig, fin] of finalUnitOf) {
        if (deps.delete(orig) && u !== fin && !(edges === softEdges && hardEdges.get(u)?.has(fin))) deps.add(fin);
      }
    }
  }
}

export function tryJointSplitScc(ctx: JointSplitContext, comp: readonly string[]): boolean {
  const built = buildJointGraph(ctx, comp);
  if (!built) return false;
  const groups = orderNodeGroups([...built.graph.nodes.keys()], built.deps);
  if (groups.length < 2) return false;
  let totalNodeLines = 0;
  let maxGroupLines = 0;
  for (const g of groups) {
    const gl = g.reduce((s, k) => s + built.graph.nodes.get(k)!.lines, 0);
    totalNodeLines += gl;
    if (gl > maxGroupLines) maxGroupLines = gl;
  }
  const minTarget = Math.max(1, maxGroupLines);
  if (minTarget > ctx.cap) return false;
  let target = ctx.cap;
  for (let attempt = 0; attempt < 16 && target >= minTarget; attempt++) {
    const batches = renderJointBatches(ctx, built.graph, groups, target);
    if (!batches) {
      let next: number;
      if (target >= totalNodeLines) {
        next = totalNodeLines - 1;
      } else {
        const shrunk = Math.min(target - 1, Math.floor(target * 0.95));
        next = shrunk < minTarget && target > minTarget ? minTarget : shrunk;
      }
      if (next < minTarget || next <= 0 || next >= target) return false;
      target = next;
      continue;
    }
    const over = Math.max(...batches.map((b) => b.lines - ctx.cap));
    if (over <= 0) {
      applyJointBatches(ctx, comp, batches);
      return true;
    }
    const next = target - over;
    if (next < minTarget || next <= 0) return false;
    target = next;
  }
  return false;
}

export interface SplitGraphMaps {
  units: Map<string, SliceUnit>;
  hardEdges: Map<string, Set<string>>;
  softEdges: Map<string, Set<string>>;
  fileToUnitId: Map<string, string>;
}

export function snapshotSplitGraph(maps: SplitGraphMaps): SplitGraphMaps {
  const cloneEdges = (m: ReadonlyMap<string, Set<string>>) => new Map([...m].map(([k, v]) => [k, new Set(v)] as const));
  return { units: new Map(maps.units), hardEdges: cloneEdges(maps.hardEdges), softEdges: cloneEdges(maps.softEdges), fileToUnitId: new Map(maps.fileToUnitId) };
}

export function restoreSplitGraph(maps: SplitGraphMaps, snapshot: SplitGraphMaps): void {
  const copyInto = <V>(dst: Map<string, V>, src: ReadonlyMap<string, V>, clone: (v: V) => V) => {
    dst.clear();
    for (const [k, v] of src) dst.set(k, clone(v));
  };
  copyInto(maps.units, snapshot.units, (u) => u);
  copyInto(maps.hardEdges, snapshot.hardEdges, (v) => new Set(v));
  copyInto(maps.softEdges, snapshot.softEdges, (v) => new Set(v));
  copyInto(maps.fileToUnitId, snapshot.fileToUnitId, (v) => v);
}
