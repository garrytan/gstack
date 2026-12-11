export interface RustResolvedUse {
  file: string;
  symbol?: string;
  wildcard: boolean;
  isModDecl?: boolean;
}
import {
  TS_IDENT_RE,
  escapeRegExp,
  findBodyBraces,
  findMatchingClose,
  splitParamList,
  type ChangedSymbolInfo,
} from './name-deps-symbols';

export interface TsImportedBinding {
  imported: string;
  localName: string;
}

export interface TsNamedImport {
  specifier: string;
  bindings: TsImportedBinding[];
  isDefault: boolean;
  defaultLocal?: string;
  isNamespace: boolean;
  namespaceAlias?: string;
  isReExport: boolean;
  isInline?: boolean;
}

function parseNamedBindings(clause: string): TsImportedBinding[] {
  const bindings: TsImportedBinding[] = [];
  for (const raw of clause.split(',')) {
    const cleaned = raw.replace(/^\s*type\s+/, '').trim();
    if (!cleaned) continue;
    const parts = cleaned.split(/\s+as\s+/);
    const imported = parts[0]!.trim();
    const localName = (parts[1] ?? imported).trim();
    if (TS_IDENT_RE.test(imported) && TS_IDENT_RE.test(localName)) {
      bindings.push({ imported, localName });
    }
  }
  return bindings;
}

export const MAX_REGEX_LINE_CHARS = 8192;

export function boundSourceLines(source: string, maxLineChars = MAX_REGEX_LINE_CHARS): string {
  if (source.length <= maxLineChars) return source;
  let hasLong = false;
  let start = 0;
  while (start < source.length) {
    const nl = source.indexOf('\n', start);
    const end = nl < 0 ? source.length : nl;
    if (end - start > maxLineChars) {
      hasLong = true;
      break;
    }
    if (nl < 0) break;
    start = nl + 1;
  }
  if (!hasLong) return source;
  const kept: string[] = [];
  start = 0;
  while (start <= source.length) {
    const nl = source.indexOf('\n', start);
    const end = nl < 0 ? source.length : nl;
    kept.push(end - start > maxLineChars ? '' : source.slice(start, end));
    if (nl < 0) break;
    start = nl + 1;
  }
  return kept.join('\n');
}

export function extractTsNamedImports(cleanSource: string): TsNamedImport[] {
  const src = boundSourceLines(cleanSource);
  const out: TsNamedImport[] = [];
  const importRe = /(?:^|[;}\n])\s*import\s+(?:type\s+)?([^;=()]+?)\s+from\s+['"]([^'"]+)['"]/gm;
  const exportRe =
    /(?:^|[;}\n])\s*export\s+(?:type\s+)?(\{[^;=()]*\}|\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?)\s+from\s+['"]([^'"]+)['"]/gm;
  const collect = (matches: Iterable<RegExpMatchArray>, isReExport: boolean) => {
    for (const m of matches) {
      const clause = m[1]!.trim();
      const specifier = m[2]!;
      if (!clause || clause.length > 4000) continue;
      const rec: TsNamedImport = { specifier, bindings: [], isDefault: false, isNamespace: false, isReExport };
      const braceMatch = /\{([\s\S]*?)\}/.exec(clause);
      if (braceMatch) rec.bindings.push(...parseNamedBindings(braceMatch[1]!));
      const nsMatch = /\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(clause);
      if (nsMatch) {
        rec.isNamespace = true;
        rec.namespaceAlias = nsMatch[1]!;
      } else if (clause === '*') {
        rec.isNamespace = true;
      }
      const beforeBrace = clause
        .replace(/\{[\s\S]*?\}/, '')
        .replace(/\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*/, '')
        .replace(/,/g, '')
        .trim();
      if (beforeBrace && TS_IDENT_RE.test(beforeBrace)) {
        rec.isDefault = true;
        rec.defaultLocal = beforeBrace;
      }
      out.push(rec);
    }
  };
  collect(src.matchAll(importRe), false);
  collect(src.matchAll(exportRe), true);

  const reqDestrRe = /(?:const|let|var)\s+\{([^}]+)\}\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/gm;
  for (const m of src.matchAll(reqDestrRe)) {
    const bindings: TsImportedBinding[] = [];
    for (const part of m[1]!.split(',')) {
      const segs = part.split(':');
      const imported = segs[0]?.split('=')[0]?.trim();
      const localName = (segs[1] ?? segs[0])?.split('=')[0]?.trim();
      if (imported && localName && TS_IDENT_RE.test(imported) && TS_IDENT_RE.test(localName)) {
        bindings.push({ imported, localName });
      }
    }
    out.push({ specifier: m[2]!, bindings, isDefault: false, isNamespace: false, isReExport: false });
  }
  const inlineRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)(?:\s*\.\s*([A-Za-z_$][A-Za-z0-9_$]*))?/g;
  for (const m of src.matchAll(inlineRe)) {
    const member = m[2] && m[2] !== 'then' && m[2] !== 'catch' ? m[2] : undefined;
    out.push({
      specifier: m[1]!,
      bindings: member ? [{ imported: member, localName: member }] : [],
      isDefault: false,
      isNamespace: !member,
      isReExport: false,
      isInline: true,
    });
  }
  return out;
}

type ReceiverInfo = { typeNames: Set<string>; receivers: Set<string>; returningFns: Set<string> };
const sourceScanCache: { source: string | null; bounded: string; tokens: Set<string>; receivers: Map<string, ReceiverInfo> } = {
  source: null,
  bounded: '',
  tokens: new Set(),
  receivers: new Map(),
};

function scanCacheFor(cleanSource: string): typeof sourceScanCache {
  if (sourceScanCache.source !== cleanSource) {
    const bounded = boundSourceLines(cleanSource);
    sourceScanCache.source = cleanSource;
    sourceScanCache.bounded = bounded;
    sourceScanCache.tokens = new Set(bounded.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? []);
    sourceScanCache.receivers = new Map();
  }
  return sourceScanCache;
}

export function collectReceiversForSymbol(cleanSource: string, localName: string): ReceiverInfo {
  const entry = scanCacheFor(cleanSource);
  let hit = entry.receivers.get(localName);
  if (!hit) {
    hit = scanReceiversForSymbol(entry.bounded, localName);
    entry.receivers.set(localName, hit);
  }
  return hit;
}

function scanReceiversForSymbol(cleanSource: string, localName: string): ReceiverInfo {
  const typeNames = new Set<string>([localName]);
  const escLocal = escapeRegExp(localName);
  const aliasRe = new RegExp(
    `(?:^|[;}\\n])\\s*(?:export\\s+)?type\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*(?:<[^>]{0,120}>)?\\s*=\\s*[^;\\n]{0,200}(?<![A-Za-z0-9_$])${escLocal}(?![A-Za-z0-9_$])`,
    'gm',
  );
  for (const m of cleanSource.matchAll(aliasRe)) typeNames.add(m[1]!);

  const receivers = new Set<string>([localName]);
  const returningFns = new Set<string>();
  const typeAlt = [...typeNames].map(escapeRegExp).join('|');

  const typedBindRe = /(?<![A-Za-z0-9_$])([A-Za-z_$][A-Za-z0-9_$]*)\s*\??\s*:\s*((?:[^=;,){}<\n]|<[^>\n]{0,160}>){1,240})/g;
  const typeHitRe = new RegExp(`(?<![A-Za-z0-9_$'"])(?:${typeAlt})(?![A-Za-z0-9_$'"])`);
  for (const m of cleanSource.matchAll(typedBindRe)) {
    if (typeHitRe.test(m[2]!)) receivers.add(m[1]!);
  }
  const newBindRe = new RegExp(
    `(?<![A-Za-z0-9_$])([A-Za-z_$][A-Za-z0-9_$]*)\\s*=\\s*(?:await\\s+)?new\\s+(?:${typeAlt})(?![A-Za-z0-9_$])`,
    'g',
  );
  for (const m of cleanSource.matchAll(newBindRe)) receivers.add(m[1]!);
  const asCastRe = new RegExp(`\\bas\\s+(?:readonly\\s+)?(?:${typeAlt})(?![A-Za-z0-9_$])`, 'g');
  for (const m of cleanSource.matchAll(asCastRe)) {
    const idx = m.index!;
    const before = cleanSource.slice(Math.max(0, idx - 256), idx);
    const stmtStart = Math.max(
      before.lastIndexOf(';'),
      before.lastIndexOf('\n'),
      before.lastIndexOf('{'),
      before.lastIndexOf('}'),
    );
    const lhs = /(?<![A-Za-z0-9_$])([A-Za-z_$][A-Za-z0-9_$]*)\s*=(?!=)/.exec(before.slice(stmtStart + 1));
    if (lhs) receivers.add(lhs[1]!);
  }

  const retFnRe = new RegExp(
    `(?<![A-Za-z0-9_$])([A-Za-z_$][A-Za-z0-9_$]*)\\s*(?:<[^>]{0,160}>)?\\s*\\([^)]{0,400}\\)\\s*:\\s*(?:Promise\\s*<\\s*)?(?:${typeAlt})(?![A-Za-z0-9_$])`,
    'g',
  );
  for (const m of cleanSource.matchAll(retFnRe)) returningFns.add(m[1]!);

  const recvAlt = [...receivers].map(escapeRegExp).join('|');
  const propCopyRe = new RegExp(
    `(?:const|let|var)\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*=\\s*(?:await\\s+)?(?:this\\.)?(?:${recvAlt})(?![A-Za-z0-9_$])`,
    'g',
  );
  for (const m of cleanSource.matchAll(propCopyRe)) receivers.add(m[1]!);

  const loopRe = new RegExp(
    `for\\s*\\(\\s*(?:const|let|var)\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s+of\\s+(?:this\\.)?(?:${recvAlt})(?![A-Za-z0-9_$])`,
    'g',
  );
  for (const m of cleanSource.matchAll(loopRe)) receivers.add(m[1]!);

  const iterCbRe = new RegExp(
    `(?<![A-Za-z0-9_$])(?:${recvAlt})\\s*\\??\\.\\s*(?:map|forEach|filter|find|some|every|flatMap)\\s*\\(\\s*(?:async\\s+)?\\(?\\s*([A-Za-z_$][A-Za-z0-9_$]*)`,
    'g',
  );
  for (const m of cleanSource.matchAll(iterCbRe)) receivers.add(m[1]!);

  if (returningFns.size > 0) {
    const fnAlt = [...returningFns].map(escapeRegExp).join('|');
    const fnAssignRe = new RegExp(
      `(?:const|let|var)\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*=\\s*(?:await\\s+)?(?:this\\.)?(?:${fnAlt})\\s*\\(`,
      'g',
    );
    for (const m of cleanSource.matchAll(fnAssignRe)) receivers.add(m[1]!);
  }
  return { typeNames, receivers, returningFns };
}

function findPrecedingObjectBody(source: string, idx: number): string | null {
  let i = idx - 1;
  while (i >= 0 && /\s/.test(source[i]!)) i--;
  if (i < 0 || source[i] !== '}') return null;
  let depth = 0;
  for (let j = i; j >= 0; j--) {
    const ch = source[j]!;
    if (ch === '}') depth++;
    else if (ch === '{') {
      depth--;
      if (depth === 0) return source.slice(j + 1, i);
    }
  }
  return null;
}

export function importerReferencesAnyMember(
  cleanSource: string,
  localName: string,
  allHardMembers: ReadonlySet<string>,
  _changedMembers: ReadonlySet<string>,
  unionHardMembers: ReadonlySet<string>,
): boolean {
  if (allHardMembers.size === 0) return false;
  const cacheEntry = scanCacheFor(cleanSource);
  const tokens = cacheEntry.tokens;
  cleanSource = cacheEntry.bounded;
  const hardMembers = new Set<string>();
  for (const m of allHardMembers) if (m === 'constructor' || tokens.has(m)) hardMembers.add(m);
  if (hardMembers.size === 0) {
    let unionHit = false;
    for (const u of unionHardMembers) if (cleanSource.includes(u)) { unionHit = true; break; }
    if (!unionHit) return false;
    hardMembers.add('\u0000');
  }
  const { typeNames, receivers, returningFns } = collectReceiversForSymbol(cleanSource, localName);
  const memberAlt = [...hardMembers].map(escapeRegExp).join('|');
  const recvAlt = [...receivers].map(escapeRegExp).join('|');
  const typeAlt = [...typeNames].map(escapeRegExp).join('|');

  const dotOrBracketRe = new RegExp(
    `(?<![A-Za-z0-9_$])(?:${recvAlt})(?:\\s*\\??\\.\\s*(?:${memberAlt})(?![A-Za-z0-9_$])|\\s*(?:\\??\\.)?\\[\\s*['"](?:${memberAlt})['"]\\s*\\])`,
  );
  if (dotOrBracketRe.test(cleanSource)) return true;

  const inlineCastOrNewRe = new RegExp(
    `(?:\\bas\\s+(?:${typeAlt})|\\bnew\\s+(?:${typeAlt})\\s*\\([^)]{0,160}\\)|<[^>;\\n]{0,120}\\b(?:${typeAlt})\\b[^>;\\n]{0,120}>\\s*\\([^)]{0,160}\\))\\s*\\)?\\s*\\??\\.\\s*(?:${memberAlt})(?![A-Za-z0-9_$])`,
  );
  if (inlineCastOrNewRe.test(cleanSource)) return true;

  if (returningFns.size > 0) {
    const fnAlt = [...returningFns].map(escapeRegExp).join('|');
    const fnDotRe = new RegExp(`(?<![A-Za-z0-9_$])(?:${fnAlt})\\s*\\([^)]{0,160}\\)\\s*\\??\\.\\s*(?:${memberAlt})(?![A-Za-z0-9_$])`);
    if (fnDotRe.test(cleanSource)) return true;
  }

  const memberTokenRe = new RegExp(`(?<![A-Za-z0-9_$])(?:${memberAlt})(?![A-Za-z0-9_$])`);
  const destrRecvTailRe = new RegExp(
    `\\}\\s*=\\s*(?:await\\s+)?(?:this\\.)?(?:${recvAlt})(?![A-Za-z0-9_$])`,
    'g',
  );
  for (const m of cleanSource.matchAll(destrRecvTailRe)) {
    const body = findPrecedingObjectBody(cleanSource, m.index! + 1);
    if (body && memberTokenRe.test(body)) return true;
  }

  const destrTypeTailRe = new RegExp(
    `\\}\\s*:\\s*[^=;,){}\\n]{0,200}(?<![A-Za-z0-9_$])(?:${typeAlt})(?![A-Za-z0-9_$])`,
    'g',
  );
  for (const m of cleanSource.matchAll(destrTypeTailRe)) {
    const body = findPrecedingObjectBody(cleanSource, m.index! + 1);
    if (body && memberTokenRe.test(body)) return true;
  }

  const utilRe = new RegExp(
    `(?:Pick|Omit|Extract|Exclude)\\s*<[^>;]{0,200}(?<![A-Za-z0-9_$])(?:${typeAlt})(?![A-Za-z0-9_$])[^>;]{0,200}['"](?:${memberAlt})['"]`,
  );
  if (utilRe.test(cleanSource)) return true;

  if (hardMembers.has('constructor')) {
    const ctorRe = new RegExp(`\\b(?:new|extends)\\s+(?:${typeAlt})(?![A-Za-z0-9_$])`);
    if (ctorRe.test(cleanSource)) return true;
  }

  // Class method/property declarations inside `class ... implements ...` are not member accesses on an imported value;
  // only `extends` subclasses using `override` or `super.<member>` require the base class member to exist first.
  const overrideOrSuperRe = new RegExp(
    `(?:\\boverride\\s+(?:(?:public|protected|readonly|static|async|get|set)\\s+)*(?:${memberAlt})\\s*\\??\\s*[:(]|\\bsuper\\s*\\.\\s*(?:${memberAlt})(?![A-Za-z0-9_$]))`,
  );
  const extendsRe = new RegExp(`\\bextends\\s+[^{;]{0,300}(?<![A-Za-z0-9_$])(?:${typeAlt})(?![A-Za-z0-9_$])`, 'g');
  for (const m of cleanSource.matchAll(extendsRe)) {
    const b = findBodyBraces(cleanSource, m.index! + m[0]!.length);
    if (!b) continue;
    const body = cleanSource.slice(b.open + 1, b.close);
    if (overrideOrSuperRe.test(body)) return true;
  }

  const litKeyRe = new RegExp(`(?:^|[{,\\n])\\s*(?:${memberAlt})\\s*(?:[:(,}\\n]|$)`, 'm');
  const assignLitRe = new RegExp(`:\\s*(?:${typeAlt})\\s*=\\s*\\{`, 'g');
  for (const m of cleanSource.matchAll(assignLitRe)) {
    const b = findBodyBraces(cleanSource, m.index! + m[0]!.length - 1);
    if (b && litKeyRe.test(cleanSource.slice(b.open + 1, b.close))) return true;
  }
  const asLitRe = new RegExp(`\\b(?:as|satisfies)\\s+(?:${typeAlt})(?![A-Za-z0-9_$])`, 'g');
  for (const m of cleanSource.matchAll(asLitRe)) {
    const body = findPrecedingObjectBody(cleanSource, m.index!);
    if (body && litKeyRe.test(body)) return true;
  }

  const keyofRe = new RegExp(`\\bkeyof\\s+(?:${typeAlt})(?![A-Za-z0-9_$])`, 'g');
  for (const m of cleanSource.matchAll(keyofRe)) {
    const before = cleanSource.slice(Math.max(0, m.index! - 160), m.index!);
    if (/\b(?:as|satisfies)\s+[^;{}=]*$/.test(before)) {
      const body = findPrecedingObjectBody(cleanSource, m.index! - (/\b(?:as|satisfies)\s+[^;{}=]*$/.exec(before)![0].length));
      if (body && litKeyRe.test(body)) return true;
    }
    const assign = /^[^;{}=]{0,200}=\s*\{/.exec(cleanSource.slice(m.index!, m.index! + 260));
    if (!assign) continue;
    const b = findBodyBraces(cleanSource, m.index! + assign[0].length - 1);
    if (b && litKeyRe.test(cleanSource.slice(b.open + 1, b.close))) return true;
  }

  if (unionHardMembers.size > 0) {
    const unionAlt = [...unionHardMembers].map(escapeRegExp).join('|');
    if (new RegExp(`['"](?:${unionAlt})['"]`).test(cleanSource)) return true;
  }
  return false;
}

function callExceedsArity(cleanSource: string, fnName: string, oldMaxArity: number): boolean {
  const callRe = new RegExp(`(?<![A-Za-z0-9_$.])(?<!function\\s)${escapeRegExp(fnName)}\\s*(?:<[^>;\\n]*>)?\\s*\\(`, 'g');
  for (const m of cleanSource.matchAll(callRe)) {
    const openIdx = m.index! + m[0]!.length - 1;
    const closeIdx = findMatchingClose(cleanSource, openIdx, '(', ')');
    if (closeIdx < 0) continue;
    const inner = cleanSource.slice(openIdx + 1, closeIdx).trim();
    if (!inner) continue;
    const args = splitParamList(inner);
    if (args.some((a) => a.startsWith('...')) || args.length > oldMaxArity) return true;
  }
  return false;
}

export function importerCallsOptionalMemberPastArity(
  cleanSource: string,
  localName: string,
  optionalParamMembers: ReadonlyMap<string, number> | undefined,
): boolean {
  if (!optionalParamMembers || optionalParamMembers.size === 0) return false;
  const { typeNames, receivers, returningFns } = collectReceiversForSymbol(cleanSource, localName);
  cleanSource = scanCacheFor(cleanSource).bounded;
  const recvAlt = [...receivers].map(escapeRegExp).join('|');
  const typeAlt = [...typeNames].map(escapeRegExp).join('|');
  const fnAlt = returningFns.size > 0 ? [...returningFns].map(escapeRegExp).join('|') : '';
  for (const [mName, oldMaxArity] of optionalParamMembers) {
    const escM = escapeRegExp(mName);
    const patterns = [
      new RegExp(`(?<![A-Za-z0-9_$])(?:${recvAlt})\\s*\\??\\.\\s*${escM}\\s*(?:<[^>;\\n]*>)?\\s*\\(`, 'g'),
      new RegExp(`(?:\\bas\\s+(?:${typeAlt})|\\bnew\\s+(?:${typeAlt})\\s*\\([^)]{0,160}\\))\\s*\\)?\\s*\\??\\.\\s*${escM}\\s*(?:<[^>;\\n]*>)?\\s*\\(`, 'g'),
    ];
    if (fnAlt) {
      patterns.push(
        new RegExp(`(?<![A-Za-z0-9_$])(?:${fnAlt})\\s*\\([^)]{0,160}\\)\\s*\\??\\.\\s*${escM}\\s*(?:<[^>;\\n]*>)?\\s*\\(`, 'g'),
      );
    }
    for (const re of patterns) {
      for (const m of cleanSource.matchAll(re)) {
        const openIdx = m.index! + m[0]!.length - 1;
        const closeIdx = findMatchingClose(cleanSource, openIdx, '(', ')');
        if (closeIdx < 0) continue;
        const inner = cleanSource.slice(openIdx + 1, closeIdx).trim();
        if (!inner) continue;
        const args = splitParamList(inner);
        if (args.some((a) => a.startsWith('...')) || args.length > oldMaxArity) return true;
      }
    }
  }
  return false;
}

export function classifyTsSymbolImportEdge(
  cleanSource: string,
  localName: string,
  info: ChangedSymbolInfo,
  isReExport: boolean,
): 'hard' | 'soft' {
  if (info.change === 'added') return 'hard';
  if (isReExport) return 'soft';
  if (info.kind === 'interface' || info.kind === 'class' || info.kind === 'type' || info.kind === 'enum' || info.kind === 'object') {
    const hardMembers = new Set<string>([...info.addedMembers, ...info.changedMembers]);
    if (importerReferencesAnyMember(cleanSource, localName, hardMembers, info.changedMembers, info.unionHardMembers)) {
      return 'hard';
    }
    if (importerCallsOptionalMemberPastArity(cleanSource, localName, info.optionalParamMembers)) return 'hard';
    return 'soft';
  }
  if (info.kind === 'function') {
    if (info.signatureBroken) return 'hard';
    if (info.oldMaxArity !== undefined && callExceedsArity(scanCacheFor(cleanSource).bounded, localName, info.oldMaxArity)) return 'hard';
    return 'soft';
  }
  return 'soft';
}

export function classifyTsNamespaceImportEdge(
  cleanSource: string,
  imp: TsNamedImport,
  changedSyms: ReadonlyMap<string, ChangedSymbolInfo> | undefined,
  isNewFile: boolean,
): 'hard' | 'soft' | null {
  if (isNewFile) return 'hard';
  if (!changedSyms || changedSyms.size === 0) return null;
  if (!imp.namespaceAlias || !TS_IDENT_RE.test(imp.namespaceAlias)) {
    return 'soft';
  }
  cleanSource = scanCacheFor(cleanSource).bounded;
  const ns = imp.namespaceAlias;
  const escNs = escapeRegExp(ns);
  const accesses: Array<{ prop: string; localRef: string }> = [];

  const dotRe = new RegExp(`(?<![A-Za-z0-9_$])${escNs}\\s*\\??\\.\\s*([A-Za-z_$][A-Za-z0-9_$]*)`, 'g');
  for (const m of cleanSource.matchAll(dotRe)) accesses.push({ prop: m[1]!, localRef: `${ns}.${m[1]!}` });

  const brkRe = new RegExp(`(?<![A-Za-z0-9_$])${escNs}\\s*(?:\\??\\.)?\\[\\s*['"]([A-Za-z_$][A-Za-z0-9_$]*)['"]\\s*\\]`, 'g');
  for (const m of cleanSource.matchAll(brkRe)) accesses.push({ prop: m[1]!, localRef: `${ns}.${m[1]!}` });

  const destrRe = new RegExp(`(?:const|let|var)\\s*\\{([^}]+)\\}\\s*=\\s*${escNs}(?![A-Za-z0-9_$])`, 'g');
  for (const m of cleanSource.matchAll(destrRe)) {
    for (const part of m[1]!.split(',')) {
      const segs = part.split(':');
      const prop = segs[0]?.split('=')[0]?.trim();
      const local = (segs[1] ?? segs[0])?.split('=')[0]?.trim();
      if (prop && local && TS_IDENT_RE.test(prop) && TS_IDENT_RE.test(local)) {
        accesses.push({ prop, localRef: local });
      }
    }
  }

  if (accesses.length === 0) return null;
  let strength: 'hard' | 'soft' | null = null;
  for (const { prop, localRef } of accesses) {
    const info = changedSyms.get(prop);
    if (!info) continue;
    const edge = classifyTsSymbolImportEdge(cleanSource, localRef, info, imp.isReExport);
    if (edge === 'hard') return 'hard';
    strength = 'soft';
  }
  return strength;
}

export function classifyRustUseEdge(
  cleanSource: string,
  resolved: RustResolvedUse,
  changedSyms: ReadonlyMap<string, ChangedSymbolInfo> | undefined,
  isNewFile: boolean,
): 'hard' | 'soft' | null {
  if (resolved.isModDecl || isNewFile) return 'hard';
  if (!changedSyms || changedSyms.size === 0) return null;
  cleanSource = boundSourceLines(cleanSource);
  const checkSym = (symName: string, info: ChangedSymbolInfo): 'hard' | 'soft' => {
    if (info.change === 'added') return 'hard';
    if (info.kind === 'struct' || info.kind === 'trait' || info.kind === 'enum') {
      const hardMembers = new Set<string>([...info.addedMembers, ...info.changedMembers]);
      if (hardMembers.size === 0) return 'soft';
      const mAlt = [...hardMembers].map(escapeRegExp).join('|');
      const symEsc = escapeRegExp(symName);
      const hitRe = new RegExp(
        `(?:\\.(?:${mAlt})|::(?:${mAlt})|${symEsc}\\s*\\{[^}]*(?<![A-Za-z0-9_])(?:${mAlt})(?![A-Za-z0-9_]))(?![A-Za-z0-9_])`,
      );
      return hitRe.test(cleanSource) ? 'hard' : 'soft';
    }
    if (info.kind === 'function') return info.signatureBroken ? 'hard' : 'soft';
    return 'soft';
  };
  if (resolved.symbol) {
    const info = changedSyms.get(resolved.symbol);
    return info ? checkSym(resolved.symbol, info) : null;
  }
  if (resolved.wildcard) {
    let strength: 'hard' | 'soft' | null = null;
    for (const [sym, info] of changedSyms) {
      if (!new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(sym)}(?![A-Za-z0-9_])`).test(cleanSource)) continue;
      const edge = checkSym(sym, info);
      if (edge === 'hard') return 'hard';
      strength = 'soft';
    }
    return strength;
  }
  return null;
}
