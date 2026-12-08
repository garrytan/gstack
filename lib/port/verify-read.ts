/** Reads what a failed command printed: the places it points at and the names it mentions. Knows no tool's output format beyond `path:line`. */
import type { Atom, AtomFile } from './verify-atoms';
import { messageNames } from './text-cut';

const MAX_DIAGNOSTICS = 5000;
const PATH_LINE_RE = /((?:[A-Za-z0-9_@.+~-]+\/)*[A-Za-z0-9_@.+~-]+\.[A-Za-z0-9_]+)(?:\((\d+)|:(\d+))/g;

export interface Diagnostic {
  path: string;
  line: number;
  names: string[];
  text: string;
}

/** Finds `path:line` references in tool output. Indented lines with no path extend the diagnostic above them; other loose lines lead into the next one. */
export function parseDiagnostics(output: string, worktreeDir: string, resolve: (candidate: string) => string | null): Diagnostic[] {
  const out: Diagnostic[] = [];
  let lead: string[] = [];
  for (const rawLine of output.split(worktreeDir + '/').join('').split(/\r?\n/)) {
    if (out.length >= MAX_DIAGNOSTICS) break;
    const line = rawLine.length > 2000 ? rawLine.slice(0, 2000) : rawLine;
    if (line.trim() === '') continue;
    let hit: Diagnostic | null = null;
    for (const m of line.matchAll(PATH_LINE_RE)) {
      const found = resolve(m[1]!.replace(/^\.\//, ''));
      if (!found) continue;
      hit = { path: found, line: Number.parseInt(m[2] ?? m[3]!, 10), names: [...lead, ...messageNames(line)], text: line };
      break;
    }
    if (hit) {
      out.push(hit);
      lead = [];
    } else if (/^\s/.test(line) && out.length > 0) {
      const last = out[out.length - 1]!;
      for (const n of messageNames(line)) if (!last.names.includes(n) && last.names.length < 40) last.names.push(n);
      last.text += '\n' + line;
    } else {
      lead = [...lead, ...messageNames(line)].slice(-20);
    }
  }
  return out;
}

/** A failure that points at no file: the code-shaped words in its last lines of prose, as a diagnostic with no place. */
export function looseDiagnostic(output: string): Diagnostic | null {
  const prose = output.split('\n').filter((l) => l.trim() !== '' && !/^\s*["'{}[\],]/.test(l)).slice(-6);
  const names: string[] = [];
  for (const line of prose) {
    for (const w of line.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? []) {
      if (w.length >= 3 && /[A-Z_0-9]/.test(w.slice(1)) && !names.includes(w)) names.push(w);
    }
  }
  return names.length > 0 ? { path: '', line: 0, names: names.slice(0, 24), text: prose.join('\n') } : null;
}

/**
 * Everything a smallest failing run printed is the doing of the one unit that broke it. That unit waits for the pending atom under
 * each failing line and for the pending atoms that declare, or remove, each printed name. Returns how many such atoms it found.
 */
export function blameCulprit(
  culprit: readonly Atom[],
  cand: ReadonlySet<Atom>,
  pool: readonly Atom[],
  found: readonly Diagnostic[],
  under: (d: Diagnostic) => Atom | readonly Atom[] | null,
  maxFiles: number,
): number {
  const makers = new Map<string, Atom[]>();
  for (const a of pool) {
    if (cand.has(a)) continue;
    for (const n of new Set([...a.defs, ...a.oldDefs])) makers.set(n, [...(makers.get(n) ?? []), a]);
  }
  const culpritNames = new Set<string>();
  for (const c of culprit) {
    for (const n of c.defs) culpritNames.add(n);
    for (const n of c.oldDefs) culpritNames.add(n);
    for (const n of c.locals) culpritNames.add(n);
    for (const n of c.oldLocals) culpritNames.add(n);
  }
  // Direct pending-file diagnostics can legitimately span many implementers of one changed interface
  // (well above symbol-match maxFiles=6), so cap them separately at the widespread-breakage ceiling.
  const maxDirectFiles = Math.max(maxFiles, 30);
  const directFixers = new Map<Atom, string>();
  const directFiles = new Set<AtomFile>();
  const symbolFixers = new Map<Atom, string>();
  const symbolFiles = new Set<AtomFile>();
  const allCandidates: Array<{ diagIndex: number; name: string; list: Atom[]; files: AtomFile[] }> = [];
  const seenSyms = new Set<string>();
  for (let di = 0; di < found.length; di += 1) {
    const d = found[di]!;
    const raw = under(d);
    const hits = raw ? (Array.isArray(raw) ? raw : [raw]) : [];
    for (const at of hits) {
      if (cand.has(at)) continue;
      const sym = d.names.find((n) => culpritNames.has(n) && (at.defs.has(n) || at.oldDefs.has(n))) ?? d.names.find((n) => culpritNames.has(n)) ?? '';
      directFiles.add(at.file);
      if (!directFixers.has(at) || (directFixers.get(at) === '' && sym !== '')) directFixers.set(at, sym);
    }
    for (const name of d.names.slice(0, 16)) {
      if (seenSyms.has(name)) continue;
      seenSyms.add(name);
      const list = makers.get(name) ?? [];
      if (list.length === 0) continue;
      const files = [...new Set(list.map((a) => a.file))];
      if (files.length <= maxFiles) allCandidates.push({ diagIndex: di, name, list, files });
    }
  }
  allCandidates.sort((a, b) => a.files.length - b.files.length || a.diagIndex - b.diagIndex);
  for (const { name, list, files } of allCandidates) {
    let addedFiles = 0;
    for (const f of files) if (!symbolFiles.has(f)) addedFiles += 1;
    if (symbolFiles.size + addedFiles > maxFiles) continue;
    for (const f of files) symbolFiles.add(f);
    for (const a of list) if (!symbolFixers.has(a)) symbolFixers.set(a, name);
  }
  const combined = new Map<Atom, string>(symbolFixers);
  if (directFiles.size <= maxDirectFiles) {
    for (const [at, sym] of directFixers) {
      if (!combined.has(at) || sym !== '') combined.set(at, sym);
    }
  }
  for (const c of culprit) for (const [f, name] of combined) c.needs.set(f, name);
  return combined.size;
}
