/**
 * Refuses a review-log row that files a HIGH or CRITICAL finding as a note under a category its reviewer and the judge did not give it.
 *
 * The row's `ledger_id` names the finding in its pass's own ledger, found through the branch's recorded rounds. An id no recorded pass
 * holds is judged by the row alone (lib/finding-category.ts), and the run summary counts what the ledgers hold (ledgerBlockers).
 */
import * as path from 'node:path';
import { branchRoundsPath, readBranchRoundLedger } from './branch-review-rounds';
import { isCatastrophicOrOneWayFinding, isFiledAsNote, isProtectedCategory, statedCategory } from './finding-category';
import { hasGateTag } from './review-finding-state';
import { ledgerFindings, type LedgerFinding } from './review-ledger';
import { parsePassQualifiedLedgerId } from './review-ledger-id';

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
  const said = statedCategory(f);
  if (isProtectedCategory(recorded.category)) {
    if (said && isCatastrophicOrOneWayFinding(f)) return undefined;
    return `${f.ledger_id} was reviewed as ${recorded.category} at ${recorded.rank === 4 ? 'CRITICAL' : 'HIGH'}, and this row files it as a note under ${said || 'no category'}; log that severity and category, which keeps it open until it is fixed or its owner rules on it`;
  }
  if (!recorded.category && !isProtectedCategory(said)) {
    return `${f.ledger_id} is HIGH or CRITICAL and neither its reviewer nor the judge said what it is about; add "category" to its line in judged.jsonl, run gstack-review-dispatch judge again, then log the same category`;
  }
  return said ? undefined : `${f.ledger_id} names no category; log the one its review recorded, ${recorded.category}`;
}

export function mislabeledNotes(rows: unknown, env: NodeJS.ProcessEnv): string[] {
  const notes = Array.isArray(rows) ? rows.filter((f): f is Row => f && typeof f === 'object' && typeof f.ledger_id === 'string' && isFiledAsNote(f) && !hasGateTag(f)) : [];
  if (!notes.length || !env.GSTACK_REVIEW_REPO) return [];
  let passes: RecordedPass[];
  try {
    const at = branchRoundsPath(env.GSTACK_REVIEW_REPO, env);
    const rounds = readBranchRoundLedger(at.file, at.branch, at.slug);
    passes = [...rounds.rounds, ...(rounds.voice_slots ?? [])];
  } catch { return []; }
  const read = new Map<string, LedgerFinding[]>();
  const findingsIn = (passDir: string): LedgerFinding[] => {
    let found = read.get(passDir);
    if (!found) {
      const ledger = passLedger(passes, passDir);
      try { found = ledger ? ledgerFindings(ledger) : []; } catch { found = []; }
      read.set(passDir, found);
    }
    return found;
  };
  return notes.flatMap(f => {
    const id = parsePassQualifiedLedgerId(f.ledger_id);
    const recorded = id && findingsIn(id.passDir).find(r => r.id === id.bareId);
    return (recorded && problemWith(f, recorded)) || [];
  });
}
