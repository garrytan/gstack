/**
 * Markdown prose-unit extraction, clause splitting, and generated SKILL.md -> .tmpl
 * template attribution for W102 prose-only invariant detection.
 *
 * Zero third-party npm dependencies, zero network calls, strictly read-only.
 */
import * as path from "node:path";

export interface ProseUnit {
  line: number;
  endLine: number;
  text: string;
  paragraph: string;
  isHeading: boolean;
  inheritedBan?: boolean;
}

export interface TemplateAttribution {
  sourceFile: string;
  sourceLine?: number;
  sourceOrigin: "template" | "placeholder";
  sourcePlaceholder?: string;
}

export function stripEmphasisOutsideCode(s: string): string {
  const parts = s.split(/(`[^`]*`)/g);
  return parts
    .map((p, idx) => (idx % 2 === 1 ? p : p.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/__([^_]+)__/g, "$1")))
    .join("");
}

export function maskCodeAndQuotes(s: string): { masked: string; codes: string[]; quotes: string[] } {
  const codes: string[] = [];
  const quotes: string[] = [];
  let masked = s.replace(/\]\(([^)\r\n]+)\)/g, "](__LINK__)");
  masked = masked.replace(/`([^`\r\n]+)`/g, (_, inner: string) => {
    const id = codes.length;
    codes.push(inner);
    return `__CODE_${id}__`;
  });
  masked = masked.replace(/"([^"\r\n]{2,140})"/g, (_, inner: string) => {
    const id = quotes.length;
    quotes.push(inner);
    return `__QUOTE_${id}__`;
  });
  return { masked, codes, quotes };
}

export function restoreMasks(s: string, codes: string[], quotes: string[]): string {
  return s
    .replace(/__CODE_(\d+)__/g, (_, n: string) => `\`${codes[Number(n)] ?? ""}\``)
    .replace(/__QUOTE_(\d+)__/g, (_, n: string) => `"${quotes[Number(n)] ?? ""}"`);
}

interface LineSpan {
  lineNum: number;
  start: number;
  end: number;
}

function lineRangeForOffset(spans: LineSpan[], startOff: number, endOff: number): { line: number; endLine: number } {
  let line = spans[0]?.lineNum ?? 1;
  let endLine = line;
  for (const sp of spans) {
    if (startOff >= sp.start && startOff <= sp.end) line = sp.lineNum;
    if (endOff >= sp.start && endOff <= sp.end) endLine = sp.lineNum;
  }
  return { line, endLine: Math.max(line, endLine) };
}

function splitParagraphSentences(paragraph: string): Array<{ text: string; start: number; end: number }> {
  const out: Array<{ text: string; start: number; end: number }> = [];
  let segStart = 0;
  let inCode = false;
  let inQuote = false;
  for (let i = 0; i < paragraph.length; i++) {
    const ch = paragraph[i]!;
    if (ch === "`" && !inQuote) { inCode = !inCode; continue; }
    if (ch === '"' && !inCode && paragraph[i - 1] !== "\\") { inQuote = !inQuote; continue; }
    if (inCode || inQuote) continue;
    if (ch === "." || ch === "!" || ch === "?") {
      // Allow optional closing markdown emphasis/parens/quotes between punctuation and whitespace (e.g. "**Never modify code.** Next")
      let endPos = i + 1;
      while (endPos < paragraph.length && (paragraph[endPos] === "*" || paragraph[endPos] === "_" || paragraph[endPos] === ")" || paragraph[endPos] === '"')) {
        endPos++;
      }
      if (endPos >= paragraph.length || !/\s/.test(paragraph[endPos]!)) continue;
      const before = paragraph.slice(Math.max(0, i - 10), i + 1);
      if (/(?:\be\.g\.|\bi\.e\.|\betc\.|\bvs\.|\bno\.|\bv\d+\.\d*\.)$/i.test(before)) continue;
      if (ch === "." && i > 0 && /\d/.test(paragraph[i - 1]!) && /\d/.test(paragraph[i + 1] ?? "")) continue;
      const after = paragraph.slice(endPos).replace(/^\s+/, "");
      if (!after || !/^[A-Z*`(\[0-9]/.test(after)) continue;
      const text = paragraph.slice(segStart, endPos).trim();
      if (text.length >= 12) out.push({ text, start: segStart, end: endPos });
      segStart = endPos;
      while (segStart < paragraph.length && /\s/.test(paragraph[segStart]!)) segStart++;
      i = endPos - 1;
    }
  }
  if (segStart < paragraph.length) {
    const text = paragraph.slice(segStart).trim();
    if (text.length >= 12) out.push({ text, start: segStart, end: paragraph.length });
  }
  return out;
}

/** Extract logical prose units (unwrapped paragraphs/bullets + rule-bearing headings) with line numbers. */
export function extractProseUnits(text: string): ProseUnit[] {
  const rawLines = text.split(/\r?\n/);
  const units: ProseUnit[] = [];

  let fenceChar = "";
  let fenceLen = 0;
  let inHtmlComment = false;
  let buf = "";
  let spans: LineSpan[] = [];
  let pendingBanList = false;
  let currentUnitInheritedBan = false;

  const flush = () => {
    if (!buf.trim() || spans.length === 0) { buf = ""; spans = []; currentUnitInheritedBan = false; return; }
    const paragraph = buf.trim();
    const leadTrim = buf.length - buf.trimStart().length;
    for (const seg of splitParagraphSentences(paragraph)) {
      const { line, endLine } = lineRangeForOffset(
        spans,
        seg.start + leadTrim,
        Math.max(seg.start + leadTrim, seg.end + leadTrim - 1),
      );
      units.push({
        line,
        endLine,
        text: seg.text,
        paragraph,
        isHeading: false,
        ...(currentUnitInheritedBan ? { inheritedBan: true } : {}),
      });
    }
    const strippedPara = stripEmphasisOutsideCode(paragraph).trim();
    if (!currentUnitInheritedBan && /^(?:never(?:\s+do)?|do\s+not(?:\s+do)?|don['’]t|forbidden|prohibited)\s*:$/i.test(strippedPara)) {
      pendingBanList = true;
    }
    buf = "";
    spans = [];
    currentUnitInheritedBan = false;
  };

  let frontmatterEnd = -1;
  if (rawLines.length > 2 && rawLines[0]!.trim() === "---") {
    let sawYamlKey = false;
    const scanMax = Math.min(rawLines.length, 120);
    for (let j = 1; j < scanMax; j++) {
      const t = rawLines[j]!.trim();
      if (t === "---") {
        if (sawYamlKey) frontmatterEnd = j;
        break;
      }
      if (/^[a-zA-Z0-9_-]+\s*:/.test(t)) sawYamlKey = true;
    }
  }

  for (let i = 0; i < rawLines.length; i++) {
    const lineNum = i + 1;
    const raw = rawLines[i]!;
    if (i <= frontmatterEnd) continue;

    const fm = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
    if (!fenceChar) {
      if (fm && !(fm[1]![0] === "`" && fm[2]!.includes("`"))) {
        flush();
        fenceChar = fm[1]![0]!;
        fenceLen = fm[1]!.length;
        continue;
      }
    } else {
      if (fm && fm[1]![0] === fenceChar && fm[1]!.length >= fenceLen && !fm[2]!.trim()) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }

    const trimmed = raw.trim();
    if (inHtmlComment) { if (trimmed.includes("-->")) inHtmlComment = false; continue; }
    if (trimmed.startsWith("<!--")) { flush(); if (!trimmed.includes("-->")) inHtmlComment = true; continue; }
    if (!trimmed || trimmed.startsWith("|") || /^[-*_]{3,}$/.test(trimmed)) { flush(); if (trimmed) pendingBanList = false; continue; }
    if (/^#{1,6}\s+/.test(trimmed)) {
      flush();
      pendingBanList = false;
      const headingBody = trimmed.replace(/^#{1,6}\s+/, "");
      if (/[—–:-]\s*(?:never|do not|don['’]t|must not|forbid|prohibit)/i.test(headingBody)) {
        units.push({ line: lineNum, endLine: lineNum, text: headingBody, paragraph: headingBody, isHeading: true });
      }
      continue;
    }

    const isBullet = /^(?:[-*+]|\d+\.)\s+/.test(trimmed);
    const isListOrQuote = isBullet || trimmed.startsWith(">");
    const cleaned = trimmed.replace(/^>\s*/, "").replace(/^(?:[-*+]|\d+\.)\s+/, "");
    if (!cleaned) { flush(); continue; }
    if (isListOrQuote) flush();
    if (buf.length === 0) {
      if (isBullet && pendingBanList) currentUnitInheritedBan = true;
      else if (!isBullet) pendingBanList = false;
    }
    const start = buf.length === 0 ? 0 : buf.length + 1;
    buf = buf.length === 0 ? cleaned : `${buf} ${cleaned}`;
    spans.push({ lineNum, start, end: buf.length - 1 });
  }
  flush();
  return units;
}

export function splitClauses(sentence: string, clauseTriggerRe: RegExp): string[] {
  const cleaned = stripEmphasisOutsideCode(sentence);
  const { masked, codes, quotes } = maskCodeAndQuotes(cleaned);
  const clauses: string[] = [];

  for (const m of masked.matchAll(/\(([^()]{8,220})\)/g)) {
    for (const sub of m[1]!.split(/\s*;\s*/)) {
      const inner = sub.trim();
      if (inner.length >= 8 && (clauseTriggerRe.test(inner))) {
        clauses.push(restoreMasks(inner, codes, quotes));
      }
    }
  }
  const splitRe =
    /\s*(?:;|\s+[—–]\s+|\s+--\s+|,?\s+(?:but|yet)\s+(?=(?:never|do\s+not|don['’]t|must\s+not|must\s+never|shall\s+not|always|must(?:\s+always)?|shall)\b)|,\s+and\s+(?=(?:never|do\s+not|don['’]t|must\s+not|must\s+never|shall\s+not|always|must(?:\s+always)?|shall)\b))\s*/i;
  for (const part of masked.split(splitRe)) {
    const t = part.trim();
    if (t.length >= 10) clauses.push(restoreMasks(t, codes, quotes));
  }
  return clauses.length > 0 ? clauses : [cleaned];
}

function findUniquePlaceholderByAnchors(
  tmplLines: string[],
  docLines: string[],
  docLine1Based: number | undefined,
): { line: number; placeholder: string } | undefined {
  const placeholders: Array<{ idx: number; name: string }> = [];
  for (let i = 0; i < tmplLines.length; i++) {
    const m = /\{\{([A-Z0-9_]+)\}\}/.exec(tmplLines[i]!);
    if (m) placeholders.push({ idx: i, name: m[1]! });
  }
  if (placeholders.length === 0) return undefined;
  if (placeholders.length === 1) {
    return { line: placeholders[0]!.idx + 1, placeholder: placeholders[0]!.name };
  }
  if (docLine1Based === undefined || docLine1Based < 1) return undefined;

  const hitIdx = docLine1Based - 1;
  // Map literal template anchor lines (headings or unique >=18-char non-placeholder lines) to doc lines in order
  const norm = (s: string) => s.trim();
  const docIndexMap = new Map<string, number[]>();
  for (let d = 0; d < docLines.length; d++) {
    const k = norm(docLines[d]!);
    if (!k) continue;
    const arr = docIndexMap.get(k);
    if (arr) arr.push(d);
    else docIndexMap.set(k, [d]);
  }

  let prevTmplIdx = -1;
  let nextTmplIdx = tmplLines.length;
  let cursorDocIdx = 0;

  for (let t = 0; t < tmplLines.length; t++) {
    const raw = norm(tmplLines[t]!);
    if (!raw || /\{\{[A-Z0-9_]+\}\}/.test(raw)) continue;
    const isAnchor = /^#{1,6}\s+/.test(raw) || raw.length >= 18;
    if (!isAnchor) continue;
    const positions = docIndexMap.get(raw);
    if (!positions) continue;
    const matchedDoc = positions.find((p) => p >= cursorDocIdx);
    if (matchedDoc === undefined) continue;
    cursorDocIdx = matchedDoc + 1;
    if (matchedDoc < hitIdx) {
      prevTmplIdx = t;
    } else if (matchedDoc > hitIdx) {
      nextTmplIdx = t;
      break;
    }
  }

  const inSpan = placeholders.filter((p) => p.idx > prevTmplIdx && p.idx < nextTmplIdx);
  if (inSpan.length === 1) {
    return { line: inSpan[0]!.idx + 1, placeholder: inSpan[0]!.name };
  }
  return undefined;
}

/** Return repo-relative candidate .tmpl paths referenced by a scanned Markdown doc. */
export function candidateTemplatePaths(docPath: string, docText: string): string[] {
  const dir = path.posix.dirname(docPath);
  const candidates: string[] = [];
  const headerMatch = /<!--\s*AUTO-GENERATED\s+from\s+([^\s—>]+)/i.exec(docText.slice(0, 4000));
  if (headerMatch?.[1]) {
    const target = headerMatch[1].trim();
    candidates.push(path.posix.normalize(dir === "." ? target : path.posix.join(dir, target)));
  }
  if (docPath.endsWith(".md")) {
    const sibling = `${docPath}.tmpl`;
    if (!candidates.includes(sibling)) candidates.push(sibling);
  }
  return candidates.filter((c) => c.endsWith(".tmpl") && !c.startsWith("../"));
}

/** Map a generated SKILL.md hit back to its .tmpl source file and 1-based source line. */
export function resolveTemplateSource(
  docPath: string,
  docText: string,
  clauseText: string,
  tokens: string[],
  pathExists: (relPosix: string) => boolean,
  readText: (relPosix: string) => string | null,
  docLine?: number,
): TemplateAttribution | undefined {
  const tmplPath = candidateTemplatePaths(docPath, docText).find((c) => pathExists(c));
  if (!tmplPath) return undefined;

  const tmplText = readText(tmplPath);
  if (!tmplText) return { sourceFile: tmplPath, sourceOrigin: "template" };

  const tmplLines = tmplText.split(/\r?\n/);
  const normClause = stripEmphasisOutsideCode(clauseText).replace(/\s+/g, " ").trim().toLowerCase();
  const shortNeedle = normClause.slice(0, 48);

  for (let i = 0; i < tmplLines.length; i++) {
    const normLine = stripEmphasisOutsideCode(tmplLines[i]!).replace(/\s+/g, " ").trim().toLowerCase();
    if (!normLine) continue;
    if (normLine.includes(shortNeedle) || (normLine.length >= 24 && normClause.includes(normLine))) {
      return { sourceFile: tmplPath, sourceLine: i + 1, sourceOrigin: "template" };
    }
  }

  const lowTokens = tokens.map((t) => t.toLowerCase()).filter((t) => t.length >= 3);
  if (lowTokens.length > 0) {
    for (let i = 0; i < tmplLines.length; i++) {
      const win = tmplLines.slice(i, i + 3).join(" ").toLowerCase();
      if (lowTokens.every((t) => win.includes(t))) {
        return { sourceFile: tmplPath, sourceLine: i + 1, sourceOrigin: "template" };
      }
    }
  }

  const anchored = findUniquePlaceholderByAnchors(tmplLines, docText.split(/\r?\n/), docLine);
  if (anchored) {
    return {
      sourceFile: tmplPath,
      sourceLine: anchored.line,
      sourceOrigin: "placeholder",
      sourcePlaceholder: anchored.placeholder,
    };
  }
  return { sourceFile: tmplPath, sourceOrigin: "placeholder" };
}
