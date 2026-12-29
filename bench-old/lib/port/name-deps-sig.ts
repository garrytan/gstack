import { findMatchingClose, skipQuoted, splitParamList } from './name-deps-symbols';

export interface ParsedFunctionSig {
  params: Array<{ type: string; optional: boolean; rest: boolean }>;
  minArity: number;
  maxArity: number;
  returnType: string;
}

function normWs(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

export function findTopLevelEquals(snippet: string): number {
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  let i = 0;
  while (i < snippet.length) {
    const ch = snippet[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuoted(snippet, i, snippet.length);
      continue;
    }
    if (ch === '{') brace++;
    else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '<' && snippet[i + 1] !== '=') angle++;
    else if (ch === '>' && angle > 0 && snippet[i - 1] !== '=') angle--;
    else if (
      ch === '=' &&
      brace === 0 &&
      paren === 0 &&
      bracket === 0 &&
      angle === 0 &&
      snippet[i + 1] !== '>' &&
      snippet[i + 1] !== '=' &&
      snippet[i - 1] !== '!' &&
      snippet[i - 1] !== '<' &&
      snippet[i - 1] !== '>'
    ) {
      return i;
    }
    i++;
  }
  return -1;
}

function parseSingleParam(raw: string, isRust: boolean): { type: string; optional: boolean; rest: boolean } {
  const s = raw.trim();
  const rest = !isRust && s.startsWith('...');
  const noRest = rest ? s.slice(3).trim() : s;
  let eqIdx = -1;
  let colonIdx = -1;
  let depth = 0;
  for (let i = 0; i < noRest.length; i++) {
    const ch = noRest[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuoted(noRest, i, noRest.length) - 1;
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[' || (ch === '<' && noRest[i + 1] !== '=')) depth++;
    else if (ch === ')' || ch === '}' || ch === ']' || (ch === '>' && noRest[i - 1] !== '=')) depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      if (ch === ':' && colonIdx < 0) colonIdx = i;
      else if (ch === '=' && noRest[i + 1] !== '>' && eqIdx < 0) eqIdx = i;
    }
  }
  const hasDefault = !isRust && eqIdx >= 0;
  const beforeColon = colonIdx >= 0 ? noRest.slice(0, colonIdx).trim() : eqIdx >= 0 ? noRest.slice(0, eqIdx).trim() : noRest;
  const hasQ = !isRust && beforeColon.endsWith('?');
  const optional = rest || hasDefault || hasQ;
  let type = '';
  if (colonIdx >= 0) {
    type = normWs(eqIdx > colonIdx ? noRest.slice(colonIdx + 1, eqIdx) : noRest.slice(colonIdx + 1));
  }
  return { type, optional, rest };
}

export function parseFunctionSignature(snippet: string, isRust: boolean): ParsedFunctionSig | null {
  let start = 0;
  if (!isRust && /^export\s+(?:const|let|var)\b/.test(snippet)) {
    const eq = findTopLevelEquals(snippet);
    if (eq < 0) return null;
    start = eq + 1;
  }
  let openParen = -1;
  let angleDepth = 0;
  for (let i = start; i < snippet.length; i++) {
    const ch = snippet[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuoted(snippet, i, snippet.length) - 1;
      continue;
    }
    if (ch === '<' && snippet[i + 1] !== '=') angleDepth++;
    else if (ch === '>' && angleDepth > 0 && snippet[i - 1] !== '=') angleDepth--;
    else if (ch === '(' && angleDepth === 0) {
      openParen = i;
      break;
    }
  }
  if (openParen < 0) return null;
  const closeParen = findMatchingClose(snippet, openParen, '(', ')');
  if (closeParen < 0) return null;

  const rawParams = splitParamList(snippet.slice(openParen + 1, closeParen));
  const params = rawParams
    .filter((p) => !(isRust && /^(?:&(?:mut\s+)?|mut\s+)?self\b/.test(p)))
    .map((p) => parseSingleParam(p, isRust));
  let minArity = 0;
  let hasRest = false;
  for (const p of params) {
    if (p.rest) hasRest = true;
    else if (!p.optional) minArity++;
  }
  const maxArity = hasRest ? Number.POSITIVE_INFINITY : params.length;

  const after = snippet.slice(closeParen + 1);
  let returnType = '';
  if (isRust) {
    const rm = /^\s*->\s*([^{;]+?)(?:\s+where\b|\s*$)/s.exec(after);
    if (rm) returnType = normWs(rm[1]!);
  } else {
    let stopIdx = after.length;
    let d = 0;
    let arrowPos = -1;
    for (let i = 0; i < after.length; i++) {
      const ch = after[i]!;
      if (ch === '<' && after[i + 1] !== '=') d++;
      else if (ch === '>' && d > 0 && after[i - 1] !== '=') d--;
      else if (d === 0 && (ch === '{' || ch === ';')) {
        stopIdx = i;
        break;
      } else if (d === 0 && ch === '=' && after[i + 1] === '>') {
        arrowPos = i;
        stopIdx = i;
        break;
      }
    }
    const ret = after.slice(0, stopIdx).trim();
    if (ret.startsWith(':')) {
      returnType = normWs(ret.slice(1));
    } else if (!ret && arrowPos >= 0) {
      const arrowRhs = after.slice(arrowPos + 2).replace(/;\s*$/, '').trim();
      if (arrowRhs && !arrowRhs.startsWith('{')) returnType = normWs(arrowRhs);
    }
  }
  return { params, minArity, maxArity, returnType };
}

export function isArrowOrFnExpr(rhs: string): boolean {
  const s = rhs.replace(/^async\s+/, '').trim();
  if (/^function\b/.test(s) || /^[A-Za-z_$][A-Za-z0-9_$]*\s*=>/.test(s)) return true;
  let i = 0;
  if (s[0] === '<') {
    const closeAngle = findMatchingClose(s, 0, '<', '>');
    if (closeAngle < 0) return false;
    i = closeAngle + 1;
    while (i < s.length && /\s/.test(s[i]!)) i++;
  }
  if (s[i] !== '(') return false;
  const closeParen = findMatchingClose(s, i, '(', ')');
  if (closeParen < 0) return false;
  const after = s.slice(closeParen + 1);
  let d = 0;
  for (let j = 0; j < after.length; j++) {
    const ch = after[j]!;
    if (ch === '<' && after[j + 1] !== '=') d++;
    else if (ch === '>' && d > 0 && after[j - 1] !== '=') d--;
    else if (d === 0 && ch === '=' && after[j + 1] === '>') return true;
    else if (d === 0 && (ch === '{' || ch === ';')) return false;
  }
  return false;
}

export function compareFunctionSigs(
  oldSigs: readonly ParsedFunctionSig[],
  newSigs: readonly ParsedFunctionSig[],
): { broken: boolean; oldMaxArity?: number } {
  if (oldSigs.length === 0 || newSigs.length === 0) return { broken: false };
  const sameTypes = (a: ParsedFunctionSig, b: ParsedFunctionSig, count: number) => {
    for (let i = 0; i < count; i++) {
      if (a.params[i]!.type !== b.params[i]!.type) return false;
    }
    return a.returnType === b.returnType;
  };
  const exactMatch = (a: ParsedFunctionSig, b: ParsedFunctionSig) =>
    a.minArity === b.minArity &&
    a.maxArity === b.maxArity &&
    a.params.length === b.params.length &&
    sameTypes(a, b, a.params.length);
  if (oldSigs.length > 1 || newSigs.length > 1) {
    const allPreserved = oldSigs.every((os) => newSigs.some((ns) => exactMatch(os, ns)));
    return { broken: !allPreserved };
  }
  const oldSig = oldSigs[0]!;
  const newSig = newSigs[0]!;
  if (exactMatch(oldSig, newSig)) return { broken: false };
  if (
    newSig.minArity <= oldSig.minArity &&
    newSig.maxArity >= oldSig.maxArity &&
    newSig.params.length >= oldSig.params.length &&
    sameTypes(oldSig, newSig, oldSig.params.length)
  ) {
    return {
      broken: false,
      ...(newSig.maxArity > oldSig.maxArity ? { oldMaxArity: oldSig.maxArity } : {}),
    };
  }
  return { broken: true };
}

function parseSingleTsMemberMethodSig(rawLine: string): { sig: ParsedFunctionSig; optionalMember: boolean } | null {
  let s = rawLine
    .replace(/^(?:@[A-Za-z_$][A-Za-z0-9_$.]*(?:\([^)]*\))?\s*)+/, '')
    .replace(/^(?:(?:public|protected|readonly|static|abstract|override|declare|async|get|set)\s+)+/, '')
    .replace(/^\*\s*/, '')
    .trim();
  const nameMatch = /^(?:[A-Za-z_$][A-Za-z0-9_$]*|['"][A-Za-z_$][A-Za-z0-9_$-]*['"])\s*(\??)\s*/.exec(s);
  if (!nameMatch) return null;
  const optionalMember = nameMatch[1] === '?';
  const rest = s.slice(nameMatch[0]!.length).trim();
  let sig: ParsedFunctionSig | null = null;
  if (rest.startsWith('(') || rest.startsWith('<')) {
    sig = parseFunctionSignature(rest, false);
  } else if (rest.startsWith(':')) {
    const typeRhs = rest.slice(1).replace(/;\s*$/, '').trim();
    if (isArrowOrFnExpr(typeRhs)) sig = parseFunctionSignature(typeRhs, false);
  }
  return sig ? { sig, optionalMember } : null;
}

export function compareTsMemberMethodSig(
  oldSigRaw: string,
  newSigRaw: string,
): { isMethod: boolean; compatible: boolean; oldMaxArity?: number } {
  const oldLines = oldSigRaw.split('\n').map((l) => l.trim()).filter(Boolean);
  const newLines = newSigRaw.split('\n').map((l) => l.trim()).filter(Boolean);
  if (oldLines.length === 0 || newLines.length === 0) return { isMethod: false, compatible: false };
  const oldSigs: ParsedFunctionSig[] = [];
  const newSigs: ParsedFunctionSig[] = [];
  let oldOpt: boolean | null = null;
  let newOpt: boolean | null = null;
  for (const line of oldLines) {
    const parsed = parseSingleTsMemberMethodSig(line);
    if (!parsed) return { isMethod: false, compatible: false };
    oldSigs.push(parsed.sig);
    oldOpt = oldOpt === null ? parsed.optionalMember : oldOpt && parsed.optionalMember;
  }
  for (const line of newLines) {
    const parsed = parseSingleTsMemberMethodSig(line);
    if (!parsed) return { isMethod: false, compatible: false };
    newSigs.push(parsed.sig);
    newOpt = newOpt === null ? parsed.optionalMember : newOpt && parsed.optionalMember;
  }
  if (oldOpt !== newOpt) return { isMethod: true, compatible: false };
  const cmp = compareFunctionSigs(oldSigs, newSigs);
  return { isMethod: true, compatible: !cmp.broken, oldMaxArity: cmp.oldMaxArity };
}
