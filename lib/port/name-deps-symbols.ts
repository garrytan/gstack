import * as crypto from 'node:crypto';
import {
  compareFunctionSigs,
  compareTsMemberMethodSig,
  findTopLevelEquals,
  isArrowOrFnExpr,
  parseFunctionSignature,
  type ParsedFunctionSig,
} from './name-deps-sig';

export type { ParsedFunctionSig };

export const TS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function hashSnippet(snippet: string): string {
  return crypto.createHash('sha256').update(snippet).digest('hex');
}

export function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export type SymbolKind =
  | 'interface'
  | 'class'
  | 'type'
  | 'enum'
  | 'object'
  | 'function'
  | 'value'
  | 'reexport'
  | 'struct'
  | 'trait'
  | 'other';

export interface ExportedSymbol {
  name: string;
  kind: SymbolKind;
  snippetHash: string;
  isAbstract?: boolean;
  members?: Map<string, string>;
  requiredMembers?: Set<string>;
  unionMembers?: Set<string>;
  fnSigs?: ParsedFunctionSig[];
}

export interface ChangedSymbolInfo {
  name: string;
  change: 'added' | 'modified';
  kind: SymbolKind;
  isAbstract?: boolean;
  addedMembers: Set<string>;
  addedRequiredMembers: Set<string>;
  changedMembers: Set<string>;
  optionalParamMembers?: Map<string, number>;
  unionHardMembers: Set<string>;
  signatureBroken: boolean;
  oldMaxArity?: number;
}

const NEXT_TOP_DECL_RE =
  /^(?:export\b|import\b|function\b|async\s+function\b|class\b|abstract\s+class\b|interface\b|type\b|const\b|let\b|var\b|enum\b|pub\b|fn\b|struct\b|mod\b|impl\b|#\[)/;

export function skipQuoted(source: string, idx: number, end: number): number {
  const q = source[idx]!;
  let i = idx + 1;
  while (i < end) {
    if (source[i] === '\\' && i + 1 < end) {
      i += 2;
      continue;
    }
    if (source[i] === q) return i + 1;
    i++;
  }
  return end;
}

export function extractBalancedSnippet(source: string, startIdx: number, maxLen = source.length): string {
  let realStart = startIdx;
  while (realStart < source.length && /[;}\s]/.test(source[realStart]!)) realStart++;
  const end = Math.min(source.length, realStart + maxLen);
  let braceDepth = 0;
  let parenDepth = 0;
  let sawBrace = false;
  let i = realStart;
  while (i < end) {
    const ch = source[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuoted(source, i, end);
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      sawBrace = true;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (sawBrace && braceDepth === 0) return source.slice(realStart, i + 1).trim();
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === ';' && i > realStart && braceDepth === 0 && parenDepth === 0) {
      return source.slice(realStart, i + 1).trim();
    } else if (ch === '\n' && i > realStart && braceDepth === 0 && parenDepth === 0) {
      const rest = source.slice(i + 1, Math.min(end, i + 40));
      if (NEXT_TOP_DECL_RE.test(rest)) return source.slice(realStart, i).trim();
    }
    i++;
  }
  return source.slice(realStart, end).trim();
}

function normWs(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

export function findMatchingClose(source: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 0;
  let i = openIdx;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuoted(source, i, source.length);
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      if (closeCh === '>' && i > 0 && source[i - 1] === '=') {
        i++;
        continue;
      }
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

export function findBodyBraces(snippet: string, searchFrom = 0): { open: number; close: number } | null {
  let angleDepth = 0;
  let parenDepth = 0;
  let i = searchFrom;
  while (i < snippet.length) {
    const ch = snippet[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuoted(snippet, i, snippet.length);
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '<' && parenDepth === 0 && snippet[i + 1] !== '=') angleDepth++;
    else if (ch === '>' && parenDepth === 0 && angleDepth > 0 && snippet[i - 1] !== '=') angleDepth--;
    else if (ch === '{' && angleDepth === 0 && parenDepth === 0) {
      const close = findMatchingClose(snippet, i, '{', '}');
      return close > i ? { open: i, close } : null;
    }
    i++;
  }
  return null;
}

export function splitTopLevelBody(body: string, splitAfterMethodBrace: boolean): string[] {
  const rawChunks: string[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  let start = 0;
  let i = 0;
  while (i < body.length) {
    const ch = body[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuoted(body, i, body.length);
      continue;
    }
    if (ch === '{') braceDepth++;
    else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (splitAfterMethodBrace && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
        const seg = body.slice(start, i + 1).trim();
        if (seg) rawChunks.push(seg);
        start = i + 1;
      }
    } else if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '<' && body[i + 1] !== '=' && braceDepth === 0) angleDepth++;
    else if (ch === '>' && angleDepth > 0 && body[i - 1] !== '=' && braceDepth === 0) angleDepth--;
    else if (
      (ch === ';' || ch === ',' || ch === '\n') &&
      braceDepth === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      angleDepth === 0
    ) {
      const seg = body.slice(start, i).trim();
      if (seg) rawChunks.push(seg);
      start = i + 1;
    }
    i++;
  }
  const tail = body.slice(start).trim();
  if (tail) rawChunks.push(tail);

  const merged: string[] = [];
  for (const chunk of rawChunks) {
    if (merged.length > 0 && /^[|&?:)]/.test(chunk)) {
      merged[merged.length - 1] = merged[merged.length - 1] + ' ' + chunk;
    } else {
      merged.push(chunk);
    }
  }
  return merged;
}

export function parseTsMemberChunk(
  chunk: string,
  kind: SymbolKind,
): { name: string; sig: string; optional: boolean; isAbstractMember: boolean } | null {
  let s = chunk.replace(/^(?:@[A-Za-z_$][A-Za-z0-9_$.]*(?:\([^)]*\))?\s*)+/, '').trim();
  if (!s || s.startsWith('...')) return null;
  if (kind === 'class' && /^(?:private\b|#)/.test(s)) return null;
  let isAbstractMember = false;
  if (kind === 'class') {
    const modMatch = /^(?:(?:public|protected|readonly|static|abstract|override|declare|async|accessor)\s+)+/.exec(s);
    if (modMatch) {
      isAbstractMember = /\babstract\b/.test(modMatch[0]!);
      s = s.slice(modMatch[0]!.length).trim();
    }
    if (s.startsWith('#')) return null;
  } else if (kind === 'interface' || kind === 'type') {
    s = s.replace(/^readonly\s+/, '').trim();
  }
  const withoutAcc = s.replace(/^(?:(?:async|get|set)\s+)+/, '').replace(/^\*\s*/, '').trim();
  const identMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s*(\??)\s*(?:[:(<={]|$)/.exec(withoutAcc);
  const quotedMatch = !identMatch ? /^['"]([A-Za-z_$][A-Za-z0-9_$-]*)['"]\s*(\??)\s*[:(]/.exec(withoutAcc) : null;
  const name = identMatch?.[1] ?? quotedMatch?.[1];
  if (!name) return null;
  const optional = (identMatch?.[2] ?? quotedMatch?.[2] ?? '') === '?';

  let sig: string;
  if (kind === 'class') {
    const braces = findBodyBraces(chunk, 0);
    if (braces && /\)/.test(chunk.slice(0, braces.open))) {
      sig = normWs(chunk.slice(0, braces.open));
    } else {
      const eqIdx = chunk.indexOf('=');
      sig = normWs(eqIdx > 0 ? chunk.slice(0, eqIdx) : chunk);
    }
  } else if (kind === 'object') {
    const arrowIdx = chunk.indexOf('=>');
    if (arrowIdx > 0) sig = normWs(chunk.slice(0, arrowIdx));
    else {
      const braces = findBodyBraces(chunk, 0);
      sig = braces && /\)/.test(chunk.slice(0, braces.open)) ? normWs(chunk.slice(0, braces.open)) : normWs(chunk);
    }
  } else {
    sig = normWs(chunk);
  }
  return { name, sig, optional, isAbstractMember };
}

function extractTsContainerMembers(
  kind: SymbolKind,
  snippet: string,
  isAbstract = false,
): { members: Map<string, string>; requiredMembers?: Set<string>; unionMembers?: Set<string> } {
  const members = new Map<string, string>();
  const trackRequired = kind === 'interface' || kind === 'type' || (kind === 'class' && isAbstract);
  const requiredMembers = trackRequired ? new Set<string>() : undefined;
  const addMember = (name: string, sig: string, required: boolean) => {
    const prev = members.get(name);
    members.set(name, prev ? prev + '\n' + sig : sig);
    if (required && requiredMembers) requiredMembers.add(name);
  };

  if (kind === 'type') {
    const eqIdx = snippet.indexOf('=');
    if (eqIdx < 0) return { members };
    const rhs = snippet.slice(eqIdx + 1).replace(/;\s*$/, '').trim();
    let idx = 0;
    let foundBlock = false;
    while (idx < rhs.length) {
      const braces = findBodyBraces(rhs, idx);
      if (!braces) break;
      foundBlock = true;
      for (const ch of splitTopLevelBody(rhs.slice(braces.open + 1, braces.close), false)) {
        const parsed = parseTsMemberChunk(ch, 'type');
        if (parsed) addMember(parsed.name, parsed.sig, !parsed.optional);
      }
      idx = braces.close + 1;
    }
    if (!foundBlock) {
      const parts = rhs.split('|').map((p) => p.trim()).filter(Boolean);
      const unionSet = new Set<string>();
      for (const p of parts) {
        const lit = /^['"]([^'"\n]+)['"]$/.exec(p);
        if (lit) unionSet.add(lit[1]!);
      }
      if (unionSet.size > 0 && unionSet.size === parts.length) {
        for (const u of unionSet) addMember(u, u, false);
        return { members, unionMembers: unionSet };
      }
    }
    return { members, requiredMembers: foundBlock ? requiredMembers : undefined };
  }

  const searchFrom = kind === 'object' ? Math.max(0, findTopLevelEquals(snippet)) : 0;
  const braces = findBodyBraces(snippet, searchFrom);
  if (!braces) return { members, requiredMembers };
  const body = snippet.slice(braces.open + 1, braces.close);
  for (const ch of splitTopLevelBody(body, kind === 'class')) {
    const parsed = parseTsMemberChunk(ch, kind);
    if (parsed) {
      const req = kind === 'class' ? parsed.isAbstractMember && !parsed.optional : !parsed.optional;
      addMember(parsed.name, parsed.sig, req);
    }
  }
  return { members, requiredMembers };
}

function hasTopLevelEquals(s: string): boolean {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '<' || ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === '>' || ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === '=' && depth === 0) return true;
  }
  return false;
}

function extractRustContainerMembers(
  kind: SymbolKind,
  snippet: string,
): { members: Map<string, string>; requiredMembers?: Set<string> } {
  const members = new Map<string, string>();
  const requiredMembers = kind === 'trait' ? new Set<string>() : undefined;
  const braces = findBodyBraces(snippet, 0);
  if (!braces) return { members, requiredMembers };
  const body = snippet.slice(braces.open + 1, braces.close);
  for (const raw of splitTopLevelBody(body, kind === 'trait')) {
    const s = raw.replace(/^(?:#\[[^\]]*\]\s*)+/, '').trim();
    if (!s) continue;
    if (kind === 'trait') {
      const fnM = /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:async|unsafe|const)\s+)*fn\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(s);
      if (fnM) {
        const b = findBodyBraces(s, 0);
        members.set(fnM[1]!, normWs(b ? s.slice(0, b.open) : s));
        if (!b) requiredMembers!.add(fnM[1]!);
        continue;
      }
      const tyM = /^(?:type|const)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(s);
      if (tyM) {
        members.set(tyM[1]!, normWs(s));
        if (!hasTopLevelEquals(s)) requiredMembers!.add(tyM[1]!);
      }
    } else if (kind === 'struct') {
      const fM = /^(?:pub(?:\s*\([^)]*\))?\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:(.*)$/s.exec(s);
      if (fM) members.set(fM[1]!, normWs(fM[2]!));
    } else if (kind === 'enum') {
      const vM = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(s);
      if (vM) members.set(vM[1]!, normWs(s));
    }
  }
  return { members, requiredMembers };
}

export function splitParamList(raw: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuoted(raw, i, raw.length);
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[' || (ch === '<' && raw[i + 1] !== '=')) depth++;
    else if (ch === ')' || ch === '}' || ch === ']' || (ch === '>' && raw[i - 1] !== '=')) depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      const part = raw.slice(start, i).trim();
      if (part) out.push(part);
      start = i + 1;
    }
    i++;
  }
  const tail = raw.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}



function classifyTsSnippet(name: string, snippet: string): ExportedSymbol {
  const head = snippet.replace(/^export\s+(?:default\s+)?(?:declare\s+)?/, '').trim();
  let kind: SymbolKind = 'value';
  if (/^interface\b/.test(head)) kind = 'interface';
  else if (/^(?:abstract\s+)?class\b/.test(head)) kind = 'class';
  else if (/^type\b/.test(head)) kind = 'type';
  else if (/^(?:const\s+)?enum\b/.test(head)) kind = 'enum';
  else if (/^(?:async\s+)?function\b/.test(head)) kind = 'function';
  else if (/^reexport:/.test(snippet)) kind = 'reexport';
  else if (/^(?:const|let|var)\b/.test(head)) {
    const eqIdx = findTopLevelEquals(head);
    const rhs = eqIdx >= 0 ? head.slice(eqIdx + 1).trim() : '';
    if (isArrowOrFnExpr(rhs)) {
      kind = 'function';
    } else if (rhs.startsWith('{') || /^\(\s*\{/.test(rhs) || /^Object\.freeze\s*\(\s*\{/.test(rhs)) {
      kind = 'object';
    }
  } else if (head.startsWith('{')) {
    kind = 'object';
  }

  const isAbstract = kind === 'class' && /^abstract\s+class\b/.test(head);
  const sym: ExportedSymbol = { name, kind, snippetHash: hashSnippet(snippet), ...(isAbstract ? { isAbstract: true } : {}) };
  if (kind === 'interface' || kind === 'class' || kind === 'type' || kind === 'enum' || kind === 'object') {
    const { members, requiredMembers, unionMembers } = extractTsContainerMembers(kind, snippet, isAbstract);
    sym.members = members;
    if (requiredMembers) sym.requiredMembers = requiredMembers;
    if (unionMembers) sym.unionMembers = unionMembers;
  } else if (kind === 'function') {
    const sig = parseFunctionSignature(snippet, false);
    if (sig) sym.fnSigs = [sig];
  }
  return sym;
}

function mergeExportedSymbol(map: Map<string, ExportedSymbol>, next: ExportedSymbol): void {
  const prev = map.get(next.name);
  if (!prev) {
    map.set(next.name, next);
    return;
  }
  prev.snippetHash = hashSnippet(prev.snippetHash + '\n' + next.snippetHash);
  if (next.isAbstract) prev.isAbstract = true;
  if (next.members) {
    if (!prev.members) prev.members = new Map();
    for (const [k, v] of next.members) {
      const existing = prev.members.get(k);
      prev.members.set(k, existing ? existing + '\n' + v : v);
    }
  }
  if (next.requiredMembers) {
    if (!prev.requiredMembers) prev.requiredMembers = new Set();
    for (const r of next.requiredMembers) prev.requiredMembers.add(r);
  }
  if (next.unionMembers) {
    if (!prev.unionMembers) prev.unionMembers = new Set();
    for (const u of next.unionMembers) prev.unionMembers.add(u);
  }
  if (next.fnSigs) {
    if (!prev.fnSigs) prev.fnSigs = [];
    prev.fnSigs.push(...next.fnSigs);
  }
}

function findLocalTsDecl(cleanSource: string, localName: string): string | null {
  const localRe = new RegExp(
    `(?:^|[;}\\n])\\s*(?:declare\\s+)?(?:async\\s+function\\*?|function\\*?|abstract\\s+class|class|interface|type|const\\s+enum|enum|const|let|var)\\s+${escapeRegExp(localName)}(?![A-Za-z0-9_$])`,
  );
  const lm = localRe.exec(cleanSource);
  return lm ? extractBalancedSnippet(cleanSource, lm.index) : null;
}

export function extractTsExportMap(cleanSource: string): Map<string, ExportedSymbol> {
  const exportsMap = new Map<string, ExportedSymbol>();
  const add = (name: string, snippet: string) => mergeExportedSymbol(exportsMap, classifyTsSnippet(name, snippet));

  const declRe =
    /(?:^|[;}\n])\s*export\s+(?:declare\s+)?(?:(?:async\s+)?function\*?|abstract\s+class|class|interface|type|const\s+enum|enum|namespace|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;
  for (const m of cleanSource.matchAll(declRe)) {
    add(m[1]!, extractBalancedSnippet(cleanSource, m.index!));
  }

  const destrRe = /(?:^|[;}\n])\s*export\s+(?:const|let|var)\s+\{([^}]+)\}/gm;
  for (const m of cleanSource.matchAll(destrRe)) {
    const snippet = extractBalancedSnippet(cleanSource, m.index!);
    for (const part of m[1]!.split(',')) {
      const alias = part.split(':').pop()?.split('=')[0]?.trim();
      if (alias && TS_IDENT_RE.test(alias)) add(alias, snippet);
    }
  }

  const defaultRe = /(?:^|[;}\n])\s*export\s+default\b/gm;
  for (const m of cleanSource.matchAll(defaultRe)) {
    const snippet = extractBalancedSnippet(cleanSource, m.index!);
    const bareIdent = /^export\s+default\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*;?$/.exec(snippet);
    const resolved = bareIdent ? findLocalTsDecl(cleanSource, bareIdent[1]!) : null;
    add('default', resolved ?? snippet);
  }

  const namedListRe = /(?:^|[;}\n])\s*export\s+(?:type\s+)?\{([^}]+)\}(?:\s*from\s*['"]([^'"]+)['"])?/gm;
  for (const m of cleanSource.matchAll(namedListRe)) {
    const fromSpec = m[2];
    for (const rawItem of m[1]!.split(',')) {
      const cleaned = rawItem.replace(/^\s*type\s+/, '').trim();
      if (!cleaned) continue;
      const parts = cleaned.split(/\s+as\s+/);
      const localName = parts[0]!.trim();
      const exportedName = (parts[1] ?? localName).trim();
      if (!TS_IDENT_RE.test(exportedName)) continue;
      if (fromSpec) {
        add(exportedName, `reexport:${fromSpec}:${localName}`);
      } else if (TS_IDENT_RE.test(localName)) {
        const localSnippet = findLocalTsDecl(cleanSource, localName);
        add(exportedName, localSnippet ?? m[0]!);
      }
    }
  }

  const starAsRe = /(?:^|[;}\n])\s*export\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+['"]([^'"]+)['"]/gm;
  for (const m of cleanSource.matchAll(starAsRe)) add(m[1]!, `reexport:${m[2]!}:*`);

  const cjsPropRe = /(?:^|[;}\n])\s*(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/gm;
  for (const m of cleanSource.matchAll(cjsPropRe)) {
    add(m[1]!, extractBalancedSnippet(cleanSource, m.index!));
  }
  return exportsMap;
}

export function extractRustPubItemMap(
  cleanSource: string,
  expandUse: (expr: string) => Array<{ segments: string[]; wildcard: boolean }>,
): Map<string, ExportedSymbol> {
  const items = new Map<string, ExportedSymbol>();
  const pubRe =
    /(?:^|[;{}])\s*pub(?:\s*\([^)]*\))?\s+(?:(?:async|unsafe|const)\s+)*(?:extern\s+(?:"[^"]*"\s+)?)?(fn|struct|enum|trait|type|const|static|mod)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  for (const m of cleanSource.matchAll(pubRe)) {
    const kw = m[1]!;
    const name = m[2]!;
    const snippet = extractBalancedSnippet(cleanSource, m.index!);
    const kind: SymbolKind =
      kw === 'fn' ? 'function' : kw === 'struct' ? 'struct' : kw === 'trait' ? 'trait' : kw === 'enum' ? 'enum' : kw === 'type' ? 'type' : 'value';
    const sym: ExportedSymbol = { name, kind, snippetHash: hashSnippet(snippet) };
    if (kind === 'struct' || kind === 'trait' || kind === 'enum') {
      const extracted = extractRustContainerMembers(kind, snippet);
      sym.members = extracted.members;
      if (extracted.requiredMembers) sym.requiredMembers = extracted.requiredMembers;
    } else if (kind === 'function') {
      const sig = parseFunctionSignature(snippet, true);
      if (sig) sym.fnSigs = [sig];
    }
    mergeExportedSymbol(items, sym);
  }
  const pubUseRe = /(?:^|[;{}])\s*pub(?:\s*\([^)]*\))?\s+use\s+([^;]+);/gm;
  for (const m of cleanSource.matchAll(pubUseRe)) {
    for (const t of expandUse(m[1]!)) {
      const leaf = t.segments[t.segments.length - 1];
      if (leaf && !t.wildcard) mergeExportedSymbol(items, { name: leaf, kind: 'reexport', snippetHash: hashSnippet(m[0]!) });
    }
  }
  const macroRe = /#\[macro_export\]\s*macro_rules!\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  for (const m of cleanSource.matchAll(macroRe)) {
    mergeExportedSymbol(items, {
      name: m[1]!,
      kind: 'other',
      snippetHash: hashSnippet(extractBalancedSnippet(cleanSource, m.index!)),
    });
  }
  return items;
}

export function diffExportMaps(
  oldMap: ReadonlyMap<string, ExportedSymbol>,
  newMap: ReadonlyMap<string, ExportedSymbol>,
): Map<string, ChangedSymbolInfo> {
  const changed = new Map<string, ChangedSymbolInfo>();
  for (const [sym, newInfo] of newMap) {
    const oldInfo = oldMap.get(sym);
    if (!oldInfo) {
      changed.set(sym, {
        name: sym,
        change: 'added',
        kind: newInfo.kind,
        ...(newInfo.isAbstract ? { isAbstract: true } : {}),
        addedMembers: new Set(newInfo.members?.keys() ?? []),
        addedRequiredMembers: new Set(),
        changedMembers: new Set(),
        unionHardMembers: new Set(newInfo.unionMembers ?? []),
        signatureBroken: false,
      });
      continue;
    }
    if (oldInfo.snippetHash === newInfo.snippetHash) continue;
    const addedMembers = new Set<string>();
    const addedRequiredMembers = new Set<string>();
    const changedMembers = new Set<string>();
    const optionalParamMembers = new Map<string, number>();
    const unionHardMembers = new Set<string>();
    const isTsContainer =
      newInfo.kind === 'interface' || newInfo.kind === 'class' || newInfo.kind === 'type' || newInfo.kind === 'object';
    if (newInfo.members && oldInfo.members) {
      for (const [mName, mSig] of newInfo.members) {
        const oldSig = oldInfo.members.get(mName);
        if (oldSig === undefined) {
          addedMembers.add(mName);
          if (newInfo.unionMembers?.has(mName)) unionHardMembers.add(mName);
        } else if (oldSig !== mSig) {
          if (isTsContainer) {
            const cmp = compareTsMemberMethodSig(oldSig, mSig);
            if (cmp.isMethod && cmp.compatible) {
              if (cmp.oldMaxArity !== undefined) optionalParamMembers.set(mName, cmp.oldMaxArity);
              continue;
            }
          }
          changedMembers.add(mName);
        }
      }
    }
    if (newInfo.requiredMembers) {
      for (const req of newInfo.requiredMembers) {
        if (!oldInfo.requiredMembers?.has(req)) addedRequiredMembers.add(req);
      }
    }
    let signatureBroken = false;
    let oldMaxArity: number | undefined;
    if (newInfo.kind === 'function' && oldInfo.kind === 'function' && oldInfo.fnSigs && newInfo.fnSigs) {
      const cmp = compareFunctionSigs(oldInfo.fnSigs, newInfo.fnSigs);
      signatureBroken = cmp.broken;
      oldMaxArity = cmp.oldMaxArity;
    }
    changed.set(sym, {
      name: sym,
      change: 'modified',
      kind: newInfo.kind,
      ...(newInfo.isAbstract ? { isAbstract: true } : {}),
      addedMembers,
      addedRequiredMembers,
      changedMembers,
      ...(optionalParamMembers.size > 0 ? { optionalParamMembers } : {}),
      unionHardMembers,
      signatureBroken,
      oldMaxArity,
    });
  }
  return changed;
}

export function markAllExportsAs(
  map: ReadonlyMap<string, ExportedSymbol>,
  change: 'added' | 'modified',
): Map<string, ChangedSymbolInfo> {
  const out = new Map<string, ChangedSymbolInfo>();
  for (const [sym, info] of map) {
    out.set(sym, {
      name: sym,
      change,
      kind: info.kind,
      ...(info.isAbstract ? { isAbstract: true } : {}),
      addedMembers: new Set(),
      addedRequiredMembers: new Set(),
      changedMembers: new Set(),
      unionHardMembers: new Set(),
      signatureBroken: false,
    });
  }
  return out;
}
