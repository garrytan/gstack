/** The markers a pull request shows for findings logged on other machines (lib/shared-findings.ts), read as review rows. */
import * as fs from 'node:fs';
import { isAuthoritativeForChannel } from './lab-provenance';
import { receiptRuns, type ReceiptRun } from './ship-receipt';

export const SHARED_FINDING = 'shared-finding';
/** Which finding of this machine a marker stands for. */
export interface SharedFindingRow { skill: typeof SHARED_FINDING; id: string; finding: string; commit: string; timestamp: string }

export const shownFindings = (body: string, env: Record<string, string | undefined>): ReceiptRun[] =>
  receiptRuns(body).filter(r => r.mark === 'finding' && /^finding-[0-9a-f]{12}$/.test(r.run ?? '') && isAuthoritativeForChannel(r, env));

export const sharedFindingRows = (logs: readonly string[]): SharedFindingRow[] => [...new Set(logs)].flatMap(file => {
  let log = '';
  try { log = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return log.split('\n').flatMap(l => { try { const r = JSON.parse(l); return r?.skill === SHARED_FINDING && typeof r.id === 'string' ? [r as SharedFindingRow] : []; } catch { return []; } });
});

/** One open finding for each marker this machine's own log does not explain. */
export function rowsFromOtherMachines(shown: readonly ReceiptRun[], logs: readonly string[]): Array<Record<string, any>> {
  if (!shown.length) return [];
  const mine = new Set(sharedFindingRows(logs).map(r => r.id));
  return shown.filter(m => !mine.has(m.run!)).map(m => ({
    skill: 'review', via: 'ship', status: 'issues_found', completed: true, timestamp: m.at, commit_full: m.head, tree: m.tree,
    findings: [{ fingerprint: m.run, severity: 'CRITICAL', action: 'open', blocking: true, summary: 'A blocking finding logged on another machine, whose review log says what it is' }],
  }));
}
