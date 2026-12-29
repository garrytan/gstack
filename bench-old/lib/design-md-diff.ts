// lib/design-md-diff.ts — update-mode decision-preservation diffing for DESIGN.md.
//
// Pure module: no I/O, no imports from scripts/. Re-exported from lib/design-md-ops.ts
// and lib/design-md.ts, and invoked by bin/gstack-design-md.ts.

import {
  tokensFlat,
  type DesignMdDoc,
} from './design-md';
import {
  METADATA_KEYS,
  isPlainObject,
} from './design-md-ops';

// ── Update-Mode Decision-Preservation Diffing ────────────────────────────────

export interface DecisionEntry {
  decision: string;
  date?: string;
  rationale: string;
}

export interface TokenDiffChange {
  key: string;
  previousValue: string;
  value: string;
  previousRaw?: string;
  raw?: string;
}

export interface DesignMdDiffResult {
  hasChanges: boolean;
  hasDrops: boolean;
  errors: string[];
  tokens: {
    added: Array<{ key: string; value: string }>;
    changed: TokenDiffChange[];
    removed: Array<{ key: string; previousValue: string }>;
  };
  sections: {
    added: string[];
    changed: string[];
    removed: string[];
  };
  decisions: {
    added: DecisionEntry[];
    changed: Array<{ decision: string; previousRationale: string; rationale: string; previousDate?: string; date?: string }>;
    removed: DecisionEntry[];
  };
}

const DECISIONS_HEADING_RE = /^(?:design\s+)?decisions?(?:\s+log)?(?:\s*[:(—–-].*)?$/i;
const DATE_LIKE_RE = /^\d{4}-\d{2}-\d{2}$/;

function splitMarkdownRow(line: string): string[] {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return inner.split(/(?<!\\)\|/).map(c => c.replace(/\\\|/g, '|').trim());
}

function isTableSeparatorRow(line: string): boolean {
  if (!line.includes('|')) return false;
  const cols = splitMarkdownRow(line);
  return cols.length >= 2 && cols.every(c => /^:?-{1,}:?$/.test(c));
}

function parseTableHeader(cols: string[]): { dateCol: number; decisionCol: number; rationaleCol: number } {
  const lower = cols.map(c => c.toLowerCase());
  const dateCol = lower.indexOf('date');
  let decisionCol = lower.indexOf('decision');
  let rationaleCol = lower.indexOf('rationale');
  if (decisionCol === -1) decisionCol = dateCol === 0 ? 1 : 0;
  if (rationaleCol === -1) {
    rationaleCol = cols.findIndex((_, idx) => idx !== dateCol && idx !== decisionCol);
    if (rationaleCol === -1) rationaleCol = decisionCol + 1;
  }
  return { dateCol, decisionCol, rationaleCol };
}

function collectRationale(cols: string[], ratIdx: number, skip: ReadonlySet<number>): string {
  const parts: string[] = [];
  const primary = (cols[ratIdx] ?? '').trim();
  if (primary) parts.push(primary);
  for (let i = 0; i < cols.length; i++) {
    if (i === ratIdx || skip.has(i)) continue;
    const cell = (cols[i] ?? '').trim();
    if (cell) parts.push(cell);
  }
  return parts.join(' | ');
}

function rowToDecision(cols: string[], dateCol: number, decisionCol: number, rationaleCol: number): DecisionEntry | null {
  if (cols.length === 0 || cols.every(c => !c)) return null;
  if (dateCol >= 0 || (decisionCol === 0 && rationaleCol === 1 && cols.length >= 3 && DATE_LIKE_RE.test(cols[0]))) {
    const dIdx = dateCol >= 0 ? dateCol : 0;
    const decIdx = dateCol >= 0 ? decisionCol : 1;
    const ratIdx = dateCol >= 0 ? rationaleCol : 2;
    const decision = (cols[decIdx] ?? '').trim();
    if (!decision) return null;
    const date = (cols[dIdx] ?? '').trim();
    const rationale = collectRationale(cols, ratIdx, new Set([dIdx, decIdx]));
    return { ...(date ? { date } : {}), decision, rationale };
  }
  const decision = (cols[decisionCol] ?? '').trim();
  if (!decision) return null;
  const rationale = collectRationale(cols, rationaleCol, new Set([decisionCol]));
  return { decision, rationale };
}

/** Extract recorded design decisions from Decisions Log sections (piped/pipeless tables or bullet lists). */
export function extractDecisions(doc: DesignMdDoc): DecisionEntry[] {
  const entries: DecisionEntry[] = [];
  for (const s of doc.sections) {
    if (!DECISIONS_HEADING_RE.test(s.heading.trim())) continue;
    const lines = s.body.replace(/\r\n/g, '\n').split('\n');
    let fence: string | null = null;
    let inTable = false;
    let dateCol = -1;
    let decisionCol = 0;
    let rationaleCol = 1;

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      const f = rawLine.match(/^(```|~~~)/);
      if (f && fence === null) { fence = f[1]; continue; }
      if (fence !== null) { if (rawLine.startsWith(fence)) fence = null; continue; }
      const line = rawLine.trim();
      if (!line) { inTable = false; dateCol = -1; decisionCol = 0; rationaleCol = 1; continue; }

      const nextTrimmed = i + 1 < lines.length ? lines[i + 1].trim() : '';
      if (!inTable && line.includes('|') && isTableSeparatorRow(nextTrimmed)) {
        ({ dateCol, decisionCol, rationaleCol } = parseTableHeader(splitMarkdownRow(line)));
        inTable = true;
        i++;
        continue;
      }

      if (inTable && line.includes('|')) {
        if (isTableSeparatorRow(line)) continue;
        const entry = rowToDecision(splitMarkdownRow(line), dateCol, decisionCol, rationaleCol);
        if (entry) entries.push(entry);
        continue;
      }

      if (line.startsWith('|')) {
        if (isTableSeparatorRow(line)) { inTable = true; continue; }
        const cols = splitMarkdownRow(line);
        const lower = cols.map(c => c.toLowerCase());
        if (!inTable && (lower.includes('decision') || lower.includes('rationale') || lower[0] === 'date')) {
          ({ dateCol, decisionCol, rationaleCol } = parseTableHeader(cols));
          continue;
        }
        const entry = rowToDecision(cols, dateCol, decisionCol, rationaleCol);
        if (entry) entries.push(entry);
        continue;
      }

      inTable = false;
      dateCol = -1; decisionCol = 0; rationaleCol = 1;
      const bullet = line.match(/^(?:[-*+]|\d+[.)])\s+(.+)$/);
      if (!bullet) continue;
      const body = bullet[1].trim();
      const bold = body.match(/^\*\*(.+?)\*\*:?\s*(.*)$/);
      if (bold) {
        const head = bold[1].trim().replace(/:$/, '');
        const dateSplit = head.match(/^(\d{4}-\d{2}-\d{2})\s*[—–:-]\s*(.+)$/);
        entries.push(dateSplit
          ? { date: dateSplit[1], decision: dateSplit[2].trim(), rationale: bold[2].trim() }
          : { decision: head, rationale: bold[2].trim() });
      } else {
        entries.push({ decision: body, rationale: '' });
      }
    }
  }
  return entries;
}

function extractRawTokens(fm: Record<string, unknown> | null): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!fm) return out;
  const walk = (prefix: string, v: unknown) => {
    if (isPlainObject(v)) {
      for (const [k, x] of Object.entries(v)) walk(prefix ? `${prefix}.${k}` : k, x);
    } else if (Array.isArray(v)) {
      out[prefix] = JSON.stringify(v);
    } else if (v !== null && v !== undefined) {
      out[prefix] = String(v);
    }
  };
  for (const [k, v] of Object.entries(fm)) {
    if (METADATA_KEYS.has(k)) continue;
    walk(k, v);
  }
  return out;
}

function indexDecisions(entries: DecisionEntry[]): Map<string, DecisionEntry> {
  const map = new Map<string, DecisionEntry>();
  const counts = new Map<string, number>();
  for (const e of entries) {
    const base = e.decision.trim().toLowerCase();
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
    map.set(`${base}\0${n}`, e);
  }
  return map;
}

function indexSections(doc: DesignMdDoc): Map<string, { heading: string; body: string }> {
  const map = new Map<string, { heading: string; body: string }>();
  const counts = new Map<string, number>();
  for (const s of doc.sections) {
    const display = s.canonical ?? s.heading.trim();
    const base = display.toLowerCase();
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
    map.set(`${base}\0${n}`, { heading: display, body: s.body.replace(/\r\n/g, '\n').trim() });
  }
  return map;
}

/** Compare two DESIGN.md documents across tokens (raw + resolved), sections, and Decisions Log entries. */
export function diffDesignMd(prev: DesignMdDoc, next: DesignMdDoc): DesignMdDiffResult {
  const errors: string[] = [];
  if (prev.unterminatedFrontmatter) {
    errors.push('previous front matter is unterminated (missing closing ---)');
  } else if (prev.frontmatterText !== null && prev.frontmatter === null) {
    errors.push(`previous front matter does not parse: ${prev.frontmatterError ?? 'unknown error'}`);
  }
  if (next.unterminatedFrontmatter) {
    errors.push('next front matter is unterminated (missing closing ---)');
  } else if (next.frontmatterText !== null && next.frontmatter === null) {
    errors.push(`next front matter does not parse: ${next.frontmatterError ?? 'unknown error'}`);
  }

  const prevResolved = tokensFlat(prev.frontmatter).tokens;
  const nextResolved = tokensFlat(next.frontmatter).tokens;
  const prevRaw = extractRawTokens(prev.frontmatter);
  const nextRaw = extractRawTokens(next.frontmatter);
  const allTokenKeys = [...new Set([
    ...Object.keys(prevRaw), ...Object.keys(nextRaw),
    ...Object.keys(prevResolved), ...Object.keys(nextResolved),
  ])].sort();

  const tokensAdded: Array<{ key: string; value: string }> = [];
  const tokensChanged: TokenDiffChange[] = [];
  const tokensRemoved: Array<{ key: string; previousValue: string }> = [];

  for (const key of allTokenKeys) {
    const hasPrev = key in prevRaw || key in prevResolved;
    const hasNext = key in nextRaw || key in nextResolved;
    const pVal = key in prevResolved ? prevResolved[key] : prevRaw[key];
    const nVal = key in nextResolved ? nextResolved[key] : nextRaw[key];
    if (!hasPrev && hasNext) {
      tokensAdded.push({ key, value: nVal });
    } else if (hasPrev && !hasNext) {
      tokensRemoved.push({ key, previousValue: pVal });
    } else if (key in prevResolved && !(key in nextResolved)) {
      tokensRemoved.push({ key, previousValue: prevResolved[key] });
    } else if (pVal !== nVal || prevRaw[key] !== nextRaw[key]) {
      const rawChanged = prevRaw[key] !== nextRaw[key];
      tokensChanged.push({
        key,
        previousValue: pVal,
        value: nVal,
        ...(rawChanged ? { previousRaw: prevRaw[key], raw: nextRaw[key] } : {}),
      });
    }
  }

  const prevSections = indexSections(prev);
  const nextSections = indexSections(next);
  const sectionsAdded: string[] = [];
  const sectionsChanged: string[] = [];
  const sectionsRemoved: string[] = [];

  for (const [k, s] of nextSections) {
    const old = prevSections.get(k);
    if (!old) sectionsAdded.push(s.heading);
    else if (old.body !== s.body) sectionsChanged.push(s.heading);
  }
  for (const [k, s] of prevSections) if (!nextSections.has(k)) sectionsRemoved.push(s.heading);

  const prevDec = indexDecisions(extractDecisions(prev));
  const nextDec = indexDecisions(extractDecisions(next));
  const decisionsAdded: DecisionEntry[] = [];
  const decisionsChanged: Array<{ decision: string; previousRationale: string; rationale: string; previousDate?: string; date?: string }> = [];
  const decisionsRemoved: DecisionEntry[] = [];

  for (const [k, d] of nextDec) {
    const old = prevDec.get(k);
    if (!old) decisionsAdded.push(d);
    else if (old.rationale !== d.rationale || old.date !== d.date) {
      decisionsChanged.push({
        decision: d.decision, previousRationale: old.rationale, rationale: d.rationale,
        ...(old.date !== undefined ? { previousDate: old.date } : {}),
        ...(d.date !== undefined ? { date: d.date } : {}),
      });
    }
  }
  for (const [k, d] of prevDec) if (!nextDec.has(k)) decisionsRemoved.push(d);

  const hasDrops = tokensRemoved.length > 0 || sectionsRemoved.length > 0 || decisionsRemoved.length > 0;
  const hasChanges = hasDrops
    || tokensAdded.length > 0 || tokensChanged.length > 0
    || sectionsAdded.length > 0 || sectionsChanged.length > 0
    || decisionsAdded.length > 0 || decisionsChanged.length > 0;

  return {
    hasChanges,
    hasDrops,
    errors,
    tokens: { added: tokensAdded, changed: tokensChanged, removed: tokensRemoved },
    sections: { added: sectionsAdded, changed: sectionsChanged, removed: sectionsRemoved },
    decisions: { added: decisionsAdded, changed: decisionsChanged, removed: decisionsRemoved },
  };
}
