/** outside-voice-state: whether the outside voice may run by itself, and whether this branch's log shows that it did. */
import * as fs from 'node:fs';
import type { BranchRoundSummary } from './branch-review-rounds';
import { isOfflineEnv } from './default-base';
import { isAuthoritativeForChannel } from './lab-provenance';
import { envOutsideVoiceDisabled, readStoredCodexReviews } from './outside-consent';
import { voiceClassFromLogRow } from './review-convergence-voices';
import type { StateRootEnv } from './state-root';

type Env = Record<string, string | undefined>;

/** Every readable row of the branch's review log, oldest first, with the logs it carried over from an earlier branch. */
function loggedRows(summary: BranchRoundSummary | null): Array<Record<string, any>> {
  if (!summary) return [];
  const files = [...(summary.carried_lineage_logs ?? []).map(l => l.review_log_path), summary.review_log];
  return [...new Set(files)].flatMap(file => {
    let log = '';
    try { log = fs.readFileSync(file, 'utf8'); } catch { return []; }
    return log.split('\n').flatMap(line => {
      try { const row = JSON.parse(line); return row && typeof row === 'object' && !Array.isArray(row) ? [row] : []; } catch { return []; }
    });
  });
}

/** Whether this branch's log shows a finished outside voice; undefined when no /gstack-ship review is logged here at all. */
export function outsideVoiceLogged(summary: BranchRoundSummary | null, env: Env): boolean | undefined {
  const rows = loggedRows(summary).filter(r => r.via === 'ship' && isAuthoritativeForChannel(r, env));
  const voice = rows.some(r => r.completed === true && r.outside_status === 'completed' && voiceClassFromLogRow({ skill: r.skill, source: r.source, outsideProvider: r.outside_provider, outsideStatus: r.outside_status }) === 'outside-voice');
  return voice || (rows.length ? false : undefined);
}

/** Why the outside voice may not run by itself, for a review plan: the user's setting, or a setting nobody can read. */
export function outsideOff(env: StateRootEnv = process.env): { reason: string; unreadable: boolean } | null {
  if (isOfflineEnv(env)) return { reason: 'GSTACK_OFFLINE is set', unreadable: false };
  const variable = envOutsideVoiceDisabled(env);
  if (variable) return { reason: variable === '--no-voice' ? 'GSTACK_NO_VOICE is set' : variable, unreadable: false };
  const stored = readStoredCodexReviews(env);
  if (stored.value === 'unreadable') return { reason: stored.detail, unreadable: true };
  return stored.value === 'disabled' ? { reason: 'codex_reviews=disabled', unreadable: false } : null;
}
