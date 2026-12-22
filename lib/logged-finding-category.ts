/**
 * Refuses a review-log row that leaves a HIGH or CRITICAL finding unanswered under a category or severity its reviewer and the judge did not give it.
 *
 * The row's `ledger_id` names the finding in its pass's own ledger, found through the branch's recorded rounds. An id no recorded pass
 * holds is judged by the row alone (lib/finding-category.ts), and the run summary counts what the ledgers hold (ledgerBlockers).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchRoundsPath } from './branch-rounds-path';
import { isCatastrophicOrOneWayFinding, isFiledAsNote, isProtectedCategory, statedCategory } from './finding-category';
import { isAuthoritativeForChannel } from './lab-provenance';
import { classifyFindingState, findingBlocks, hasGateTag } from './review-finding-state';
import { ledgerFindings, type LedgerFinding } from './review-ledger';
import { ledgerIdOf, parsePassQualifiedLedgerId } from './review-ledger-id';

type Row = Record<string, any>;
interface RecordedPass { out?: string; ledger?: string; started_at?: string }

/** The newest recorded pass kept in a directory of this name; every /ship run starts again at `p1`. */
function passLedger(passes: readonly RecordedPass[], passDir: string): string | undefined {
  const named = passes.filter(p => p.out && path.basename(p.out) === passDir)
    .sort((a, b) => String(a.started_at ?? '').localeCompare(String(b.started_at ?? '')));
  const last = named.at(-1);
  return last && (last.ledger ?? path.join(last.out!, 'review-ledger.jsonl'));
}

function problemWith(f: Row, recorded: LedgerFinding): string | undefined {
  if (recorded.rank < 3) return undefined;
  const said = statedCategory(f), id = ledgerIdOf(f), severity = recorded.rank === 4 ? 'CRITICAL' : 'HIGH';
  if (isProtectedCategory(recorded.category)) {
    if (said && isCatastrophicOrOneWayFinding(f)) return undefined;
    return `${id} was reviewed as ${recorded.category} at ${severity}, and this row records it under ${said || 'no category'}${said ? ` at ${f.severity ?? 'no severity'}` : ''} without a fix; log that severity and category, which keeps it open until it is fixed or its owner rules on it`;
  }
  if (!recorded.category && !isProtectedCategory(said)) {
    return `${id} is HIGH or CRITICAL and neither its reviewer nor the judge said what it is about; copy judged.jsonl, add "category" to its line in the copy, run gstack-review-dispatch judge with --judged <copy>, then log the same category (an entry logged from judged.jsonl stops counting if that file changes)`;
  }
  if (!recorded.category && !isCatastrophicOrOneWayFinding(f)) return `${id} was reviewed at ${severity}, and this row records it as ${said} at ${f.severity ?? 'no severity'}; log ${severity}, which keeps it open until it is fixed or its owner rules on it`;
  if (said && findingBlocks({ ...f, severity, category: recorded.category || said }) && !findingBlocks(f)) return `${id} blocks as reviewed, ${recorded.category || said} at ${severity}, and not as this row records it, ${said} at ${f.severity ?? 'no severity'}; log it as reviewed`;
  return said || !isFiledAsNote(f) ? undefined : `${id} names no category; log the one its review recorded, ${recorded.category}`;
}

export function mislabeledFindings(rows: unknown, env: NodeJS.ProcessEnv): string[] {
  const notes = Array.isArray(rows) ? rows.filter((f): f is Row => f && typeof f === 'object' && ledgerIdOf(f) && f.blocking !== true && !hasGateTag(f) && !classifyFindingState(f, { mode: 'disposition' }).isClosed) : [];
  if (!notes.length || !env.GSTACK_REVIEW_REPO) return [];
  const unreadable = (what: string, e: unknown) => `${what} can't be read, so the category of ${notes.map(ledgerIdOf).join(', ')} can't be checked (${e instanceof Error ? e.message : String(e)})`;
  let passes: RecordedPass[];
  const { file } = branchRoundsPath(env.GSTACK_REVIEW_REPO, env);
  if (!fs.existsSync(file)) return [];
  try {
    const rounds = JSON.parse(fs.readFileSync(file, 'utf8'));
    passes = [...rounds.rounds, ...(rounds.voice_slots ?? [])].filter(p => isAuthoritativeForChannel(p, env));
  } catch (e) { return [unreadable(file, e)]; }
  const read = new Map<string, LedgerFinding[]>(), problems: string[] = [];
  const findingsIn = (passDir: string): LedgerFinding[] => {
    let found = read.get(passDir);
    if (!found) {
      const ledger = passLedger(passes, passDir);
      try { found = ledger ? ledgerFindings(ledger) : []; } catch (e) { found = []; problems.push(unreadable(ledger!, e)); }
      read.set(passDir, found);
    }
    return found;
  };
  const mislabeled = notes.flatMap(f => {
    const id = parsePassQualifiedLedgerId(ledgerIdOf(f)!);
    const recorded = id && findingsIn(id.passDir).find(r => r.id === id.bareId);
    return (recorded && problemWith(f, recorded)) || [];
  });
  return [...problems, ...mislabeled];
}
