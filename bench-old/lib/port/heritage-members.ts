import type { TsFileHeritage, ResolveTsFn } from './heritage-deps';
import type { StreamBlobsFn, StripCommentsFn } from './heritage-rust';
import {
  importerCallsOptionalMemberPastArity,
  importerReferencesAnyMember,
  type TsNamedImport,
} from './name-deps-match';
import type { ChangedSymbolInfo } from './name-deps-symbols';
import type { TreeEntry } from './types';

interface InheritedMemberBundle {
  addedMembers: Set<string>;
  changedMembers: Set<string>;
  unionHardMembers: Set<string>;
  optionalParamMembers: Map<string, number>;
}

function mergeBundle(dst: InheritedMemberBundle, src: InheritedMemberBundle): boolean {
  let grew = false;
  for (const m of src.addedMembers) {
    if (!dst.addedMembers.has(m)) {
      dst.addedMembers.add(m);
      grew = true;
    }
  }
  for (const m of src.changedMembers) {
    if (!dst.changedMembers.has(m)) {
      dst.changedMembers.add(m);
      grew = true;
    }
  }
  for (const m of src.unionHardMembers) {
    if (!dst.unionHardMembers.has(m)) {
      dst.unionHardMembers.add(m);
      grew = true;
    }
  }
  for (const [m, arity] of src.optionalParamMembers) {
    const prev = dst.optionalParamMembers.get(m);
    if (prev === undefined || arity < prev) {
      dst.optionalParamMembers.set(m, arity);
      grew = true;
    }
  }
  return grew;
}

function cloneBundle(src: InheritedMemberBundle): InheritedMemberBundle {
  return {
    addedMembers: new Set(src.addedMembers),
    changedMembers: new Set(src.changedMembers),
    unionHardMembers: new Set(src.unionHardMembers),
    optionalParamMembers: new Map(src.optionalParamMembers),
  };
}

function collectMemberSeeds(
  changedExportsByFile: ReadonlyMap<string, Map<string, ChangedSymbolInfo>>,
  tsHeritageByFile: ReadonlyMap<string, TsFileHeritage>,
): Map<string, Map<string, InheritedMemberBundle>> {
  const seeds = new Map<string, Map<string, InheritedMemberBundle>>();
  for (const [originFile, changedMap] of changedExportsByFile) {
    if (!tsHeritageByFile.has(originFile)) continue;
    for (const [symName, info] of changedMap) {
      if (info.kind !== 'interface' && info.kind !== 'class' && info.kind !== 'type') continue;
      const optCount = info.optionalParamMembers?.size ?? 0;
      if (
        info.addedMembers.size === 0 &&
        info.changedMembers.size === 0 &&
        info.unionHardMembers.size === 0 &&
        optCount === 0
      ) {
        continue;
      }
      const key = originFile + '\0' + symName;
      let byOrigin = seeds.get(key);
      if (!byOrigin) {
        byOrigin = new Map();
        seeds.set(key, byOrigin);
      }
      byOrigin.set(originFile, {
        addedMembers: new Set(info.addedMembers),
        changedMembers: new Set(info.changedMembers),
        unionHardMembers: new Set(info.unionHardMembers),
        optionalParamMembers: new Map(info.optionalParamMembers ?? []),
      });
    }
  }
  return seeds;
}

function propagateInheritedMembers(
  seeds: ReadonlyMap<string, Map<string, InheritedMemberBundle>>,
  memberReverseGraph: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Map<string, InheritedMemberBundle>> {
  const state = new Map<string, Map<string, InheritedMemberBundle>>();
  const queue: string[] = [];
  for (const [key, originMap] of seeds) {
    const copy = new Map<string, InheritedMemberBundle>();
    for (const [originFile, bundle] of originMap) copy.set(originFile, cloneBundle(bundle));
    state.set(key, copy);
    queue.push(key);
  }
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const curOrigins = state.get(cur)!;
    const derived = memberReverseGraph.get(cur);
    if (!derived) continue;
    for (const next of derived) {
      let nextOrigins = state.get(next);
      if (!nextOrigins) {
        nextOrigins = new Map();
        state.set(next, nextOrigins);
      }
      let grew = false;
      for (const [originFile, bundle] of curOrigins) {
        const existing = nextOrigins.get(originFile);
        if (!existing) {
          nextOrigins.set(originFile, cloneBundle(bundle));
          grew = true;
        } else if (mergeBundle(existing, bundle)) {
          grew = true;
        }
      }
      if (grew) queue.push(next);
    }
  }
  return state;
}

function propNameMatchesType(prop: string, typeName: string): boolean {
  const p = prop.replace(/^_+/, '').toLowerCase();
  const t = typeName.toLowerCase();
  return p.length >= 3 && (t === p || t.endsWith(p) || t.startsWith(p) || (t.length >= 3 && p.endsWith(t)));
}

/** `ctx.engine.b()`: the caller never imports the type that declares `b`, so match the property to the type by its declared type or name. */
function resolveChainedMemberEdges(
  inheritedBySymKey: ReadonlyMap<string, Map<string, InheritedMemberBundle>>,
  memberChains: { byFile: ReadonlyMap<string, ReadonlySet<string>>; propTypes: ReadonlyMap<string, ReadonlySet<string>> },
  fileHardEdges: ReadonlyMap<string, Set<string>>,
  addHardFileEdge: (fromFile: string, toFile: string) => void,
): void {
  const origins = new Map<string, Array<{ sym: string; originFile: string }>>();
  for (const [key, byOrigin] of inheritedBySymKey) {
    const sym = key.slice(key.indexOf('\0') + 1);
    for (const [originFile, bundle] of byOrigin) {
      for (const member of [...bundle.addedMembers, ...bundle.changedMembers]) {
        const list = origins.get(member);
        if (list) list.push({ sym, originFile });
        else origins.set(member, [{ sym, originFile }]);
      }
    }
  }
  if (origins.size === 0) return;
  for (const [caller, chains] of memberChains.byFile) {
    for (const chain of chains) {
      const sep = chain.indexOf('\0');
      const hits = origins.get(chain.slice(sep + 1));
      if (!hits) continue;
      const prop = chain.slice(0, sep);
      for (const { sym, originFile } of hits) {
        if (originFile === caller || fileHardEdges.get(caller)?.has(originFile)) continue;
        if (memberChains.propTypes.get(prop)?.has(sym) || propNameMatchesType(prop, sym)) addHardFileEdge(caller, originFile);
      }
    }
  }
}

interface PendingInheritedCheck {
  localName: string;
  originFile: string;
  bundle: InheritedMemberBundle;
}

export function resolveTsInheritedMemberCallerEdges(opts: {
  repoRoot: string;
  trunkTree: ReadonlyMap<string, TreeEntry>;
  treePaths: ReadonlySet<string>;
  maxBlobBytes: number;
  changedTsFiles: readonly string[];
  changedExportsByFile: ReadonlyMap<string, Map<string, ChangedSymbolInfo>>;
  tsImportsByFile: ReadonlyMap<string, TsNamedImport[]>;
  memberChains?: { byFile: ReadonlyMap<string, ReadonlySet<string>>; propTypes: ReadonlyMap<string, ReadonlySet<string>> };
  tsHeritageByFile: Map<string, TsFileHeritage>;
  memberReverseGraph: ReadonlyMap<string, ReadonlySet<string>>;
  resolveWithBarrels: (startFile: string, startExport: string) => string[];
  resolveTs: ResolveTsFn;
  streamBlobs: StreamBlobsFn;
  stripComments: StripCommentsFn;
  fileHardEdges: ReadonlyMap<string, Set<string>>;
  addHardFileEdge: (fromFile: string, toFile: string) => void;
}): void {
  const {
    repoRoot,
    trunkTree,
    treePaths,
    maxBlobBytes,
    changedTsFiles,
    changedExportsByFile,
    tsImportsByFile,
    tsHeritageByFile,
    memberReverseGraph,
    resolveWithBarrels,
    resolveTs,
    streamBlobs,
    stripComments,
    fileHardEdges,
    addHardFileEdge,
  } = opts;

  const seeds = collectMemberSeeds(changedExportsByFile, tsHeritageByFile);
  if (seeds.size === 0) return;
  const inheritedBySymKey = propagateInheritedMembers(seeds, memberReverseGraph);
  if (opts.memberChains) resolveChainedMemberEdges(inheritedBySymKey, opts.memberChains, fileHardEdges, addHardFileEdge);

  const symsByFile = new Map<string, Set<string>>();
  for (const key of inheritedBySymKey.keys()) {
    const sep = key.indexOf('\0');
    if (sep < 0) continue;
    const f = key.slice(0, sep);
    const sym = key.slice(sep + 1);
    let set = symsByFile.get(f);
    if (!set) {
      set = new Set();
      symsByFile.set(f, set);
    }
    set.add(sym);
  }

  const pendingByCaller = new Map<string, PendingInheritedCheck[]>();
  const enqueue = (callerFile: string, localName: string, target: string, exported: string) => {
    for (const symKey of resolveWithBarrels(target, exported)) {
      const origins = inheritedBySymKey.get(symKey);
      if (!origins) continue;
      for (const [originFile, bundle] of origins) {
        if (originFile === callerFile) continue;
        if (fileHardEdges.get(callerFile)?.has(originFile)) continue;
        let list = pendingByCaller.get(callerFile);
        if (!list) {
          list = [];
          pendingByCaller.set(callerFile, list);
        }
        list.push({ localName, originFile, bundle });
      }
    }
  };

  for (const callerFile of changedTsFiles) {
    for (const imp of tsImportsByFile.get(callerFile) ?? []) {
      if (imp.isReExport) continue;
      const target = resolveTs(callerFile, imp.specifier, treePaths);
      if (!target) continue;
      for (const binding of imp.bindings) enqueue(callerFile, binding.localName, target, binding.imported);
      if (imp.isDefault && imp.defaultLocal) enqueue(callerFile, imp.defaultLocal, target, 'default');
      if (imp.isNamespace && imp.namespaceAlias) {
        const candidateSyms = new Set<string>(symsByFile.get(target) ?? []);
        const th = tsHeritageByFile.get(target);
        if (th) {
          for (const k of th.reExports.keys()) candidateSyms.add(k);
          for (const sf of th.starReExports) {
            for (const s of symsByFile.get(sf) ?? []) candidateSyms.add(s);
          }
        }
        for (const sym of candidateSyms) {
          enqueue(callerFile, imp.namespaceAlias + '.' + sym, target, sym);
        }
      }
    }
  }

  if (pendingByCaller.size === 0) return;
  const oidToCallers = new Map<string, string[]>();
  const oids: string[] = [];
  for (const callerFile of pendingByCaller.keys()) {
    const entry = trunkTree.get(callerFile);
    if (!entry || entry.type !== 'blob') continue;
    let list = oidToCallers.get(entry.oid);
    if (!list) {
      list = [];
      oidToCallers.set(entry.oid, list);
      oids.push(entry.oid);
    }
    list.push(callerFile);
  }
  if (oids.length === 0) return;

  streamBlobs(repoRoot, oids, maxBlobBytes, (oid, raw) => {
    const clean = stripComments(raw, 'ts');
    for (const callerFile of oidToCallers.get(oid) ?? []) {
      for (const { localName, originFile, bundle } of pendingByCaller.get(callerFile) ?? []) {
        if (fileHardEdges.get(callerFile)?.has(originFile)) continue;
        const hardMembers = new Set<string>([...bundle.addedMembers, ...bundle.changedMembers]);
        if (
          importerReferencesAnyMember(clean, localName, hardMembers, bundle.changedMembers, bundle.unionHardMembers) ||
          importerCallsOptionalMemberPastArity(clean, localName, bundle.optionalParamMembers)
        ) {
          addHardFileEdge(callerFile, originFile);
        }
      }
    }
  });
}
