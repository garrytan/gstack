/**
 * Which pass of a run a review-log row and its findings belong to, for `gstack-review-scope summary`.
 *
 * The summary names a pass by its folder (`p1`) and a finding `<folder>/<id>`. A row may name the pass by the id given to `--pass` instead
 * (`ship-x-p1/red-team#1`, which is how EARLIER_OPEN prints a finding no row listed), and may count its passes differently from the folders.
 * Each is tied to a folder only when exactly one fits. When two fit, the row's finding is given an id no pass holds, so it answers neither.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parsePassQualifiedLedgerId, positivePassNumber, type ParsedLedgerId } from './review-ledger-id';
import { rowLocus, rowTime, VOICES_SKILLS, type LedgerPass } from './review-scope';

type Row = Record<string, any>;
export interface RunPass extends LedgerPass { passId?: string; head?: string; tree?: string }

function manifestBeside(ledger: string): Row {
  try { return JSON.parse(fs.readFileSync(path.join(path.dirname(ledger), 'pass-manifest.json'), 'utf8')) ?? {}; } catch { return {}; }
}
const text = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** The tree an audit-only pass read. It is not a review round, so its row is a second opinion's of its number; undefined when the pass is another kind or no such row was logged. */
export function auditOnlyTree(ledger: string, rows: readonly Row[]): string | undefined {
  const n = /^p([1-9]\d*)$/.exec(path.basename(path.dirname(path.resolve(ledger))))?.[1];
  if (!n || manifestBeside(ledger).next !== 'audit') return undefined;
  const trees = new Set(rows.filter(r => VOICES_SKILLS.includes(r.skill) && positivePassNumber(r.pass) === Number(n)).map(r => text(r.review_binding?.start_wtree)));
  return trees.size === 1 ? [...trees][0] : undefined;
}

export function runPass(ledger: string, pass: LedgerPass, rows: readonly Row[]): RunPass {
  const m = manifestBeside(ledger);
  return { ...pass, passId: text(m.pass), head: text(m.bound_head), tree: text(m.bound_tree), ...(auditOnlyTree(ledger, rows) ? { auditOnly: true as const } : {}) };
}


export interface BoundRun {
  rows: Row[];
  /** The id a trailer or row states, as the `<folder>/<id>` it names. */ folderId: (stated: string) => string;
  /** How the rows spelled a finding the summary names by folder. */ loggedId: (id: string) => string;
  /** A summary's reason, saying so when it is about a finding that fits more than one pass. */ reason: (unbound: string) => string;
}

export function bindRunRows(rows: readonly Row[], passes: readonly RunPass[], sinceMs: number): BoundRun {
  const logged = new Map<string, string>(), unclear = new Map<string, string>();
  /** The folder form of an id. One read from a fingerprint can be an earlier run's, whose passes had the same ids, so it needs a finding at its own place (`placed`). */
  const folderIdOf = (at: ParsedLedgerId, locus: string | null, placed = false): string | undefined => {
    const stated = `${at.passDir}/${at.bareId}`;
    const holds = [...new Map(passes.filter(p => p.name && (p.name === at.passDir || p.passId === at.passDir) && p.ids?.includes(`${p.name}/${at.bareId}`)).map(p => [p.name!, p])).values()];
    const here = holds.filter(p => p.found?.some(x => x.id === at.bareId && x.locus === locus));
    const fits = placed || (holds.length > 1 && here.length === 1) ? here : holds;
    if (!fits.length) return undefined;
    if (fits.length === 1) return `${fits[0]!.name}/${at.bareId}`;
    const id = `${fits.map(p => p.name).join('-or-')}/${at.bareId}`;
    unclear.set(id, `ledger_id ${stated}: it could be ${fits.map(p => `${p.name}/${at.bareId}`).join(' or ')}, so which finding it answers is unknown; log it by its folder with the path and line it was raised at`);
    return id;
  };
  const inRun = (r: Row) => r.via === 'ship' && rowTime(r) >= sinceMs;
  const numbered = passes.filter(p => !p.fixCheck && !p.targetedOnly && !p.auditOnly && /^p[1-9]\d*$/.test(p.name ?? ''));
  const reviews = rows.filter(r => r.skill === 'review' && inRun(r));
  const without = numbered.filter(p => !reviews.some(r => `p${r.pass}` === p.name));
  const spare = reviews.filter(r => positivePassNumber(r.pass) && !numbered.some(p => p.name === `p${r.pass}`));
  // A row's timestamp has no milliseconds.
  const read = (r: Row, p: RunPass) => !!p.head && !!p.tree && r.commit_full === p.head && r.review_binding?.start_wtree === p.tree && Date.parse(r.timestamp) + 1000 > p.started;
  const passOf = new Map(without.flatMap(p => {
    const own = spare.filter(r => read(r, p));
    return own.length === 1 && without.filter(q => read(own[0]!, q)).length === 1 ? [[own[0]!, Number(p.name!.slice(1))] as const] : [];
  }));
  return {
    rows: rows.map(row => {
      if (!inRun(row)) return row;
      const findings = !Array.isArray(row.findings) ? row.findings : row.findings.map((f: Row) => {
        if (!f || typeof f !== 'object') return f;
        const own = text(f.ledger_id), fp = text(f.fingerprint) ?? '';
        const at = parsePassQualifiedLedgerId(own ?? /^.+?:\d+:(.+)$/.exec(fp)?.[1] ?? fp);
        if (!at) return f;
        const id = folderIdOf(at, rowLocus(f), !own);
        if (!id) return f;
        if (own) logged.set(id, own);
        return { ...f, ledger_id: id };
      });
      return { ...row, ...(findings === undefined ? {} : { findings }), ...(passOf.has(row) ? { pass: passOf.get(row) } : {}) };
    }),
    folderId: stated => { const at = parsePassQualifiedLedgerId(stated); return (at && folderIdOf(at, null)) ?? stated; },
    loggedId: id => logged.get(id) ?? id,
    reason: u => unclear.get(/^ledger_id (\S+):/.exec(u)?.[1] ?? '') ?? u,
  };
}
