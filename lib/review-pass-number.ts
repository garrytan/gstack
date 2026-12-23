import * as path from 'node:path';
import { readLedger } from './review-ledger';
import { parsePassQualifiedLedgerId } from './review-ledger-id';
import { reviewRowKey, rowTime } from './review-scope';

type Row = Record<string, any>;
const treeOf = (v: unknown): string => (typeof v === 'string' ? v.split(' ')[0]! : '');
const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

/** The pass folders a row itself names, through its findings file or its findings' ledger ids. */
function namedFolders(row: Row): Set<string> {
  const names = (Array.isArray(row.findings) ? row.findings : [])
    .flatMap((f: Row) => (typeof f?.ledger_id === 'string' && parsePassQualifiedLedgerId(f.ledger_id) ? [f.ledger_id.split('/')[0]!] : []));
  if (typeof row.findings_file === 'string') names.push(path.basename(path.dirname(row.findings_file)));
  return new Set(names.map((n: string) => n.replace(/-voices$/, '')).filter((n: string) => /^p[1-9]\d*$/.test(n)));
}

/**
 * This run's rows with each review's round number taken from the folder that holds its readers' answers. A row belongs to a
 * folder when both reviewed the same tree, so a wrong or missing number in the log changes nothing. A row no folder matches keeps
 * its number, and a folder no row matches stays unlogged, so the checks on the code and the answers still see both.
 */
export function alignPassNumbers(logged: readonly Row[], ledgers: readonly string[], since: string): Row[] {
  const rows = logged.map(r => (typeof r.pass === 'string' && /^[1-9]\d*$/.test(r.pass) ? { ...r, pass: Number(r.pass) } : r));
  const sinceMs = Date.parse(since);
  const reviews = rows.filter(r => r.skill === 'review' && r.via === 'ship' && rowTime(r) >= sinceMs).sort((a, b) => rowTime(a) - rowTime(b));
  const folders = ledgers.flatMap(file => {
    const name = path.basename(path.dirname(path.resolve(file)));
    if (!/^p[1-9]\d*$/.test(name)) return [];
    const events = readLedger(file);
    const trees = new Set(events.filter(e => e.event === 'rendered' || e.event === 'output').map(e => treeOf(e.tree)).filter(Boolean));
    return [{ name, pass: Number(name.slice(1)), trees, started: Date.parse(String(events[0]?.at ?? '')) }];
  }).sort((a, b) => a.started - b.started);
  const pass = new Map<Row, number>();
  const taken = new Set<string>();
  for (const sameNumber of [true, false]) for (const folder of folders) {
    if (taken.has(folder.name)) continue;
    const row = reviews.find(r => {
      const named = namedFolders(r);
      return !pass.has(r) && (r.pass === folder.pass) === sameNumber && folder.trees.has(treeOf(r.review_binding?.start_wtree))
        && !(Date.parse(String(r.timestamp)) + 1_000 < folder.started) && (named.size === 0 || named.has(folder.name))
        && (sameNumber || ![...pass.keys()].some(p => reviewRowKey(p) === reviewRowKey(r) && p.review_binding?.started_at === r.review_binding?.started_at));
    });
    if (row) { pass.set(row, folder.pass); taken.add(folder.name); }
  }
  let next = Math.max(0, ...folders.map(f => f.pass), ...reviews.map(r => (valid(r.pass) ? r.pass : 0)));
  for (const r of reviews) if (!pass.has(r) && !valid(r.pass)) pass.set(r, ++next);
  return rows.map(r => {
    const review = pass.has(r) ? r : reviews.findLast(p => r.skill !== 'review' && r.pass !== undefined && p.pass === r.pass && treeOf(p.review_binding?.start_wtree) === treeOf(r.review_binding?.start_wtree));
    const n = review && pass.get(review);
    return n === undefined || n === r.pass ? r : { ...r, pass: n };
  });
}
