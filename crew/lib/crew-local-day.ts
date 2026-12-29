/**
 * crew-local-day — the owner's daily limit for one project, who leads its
 * workers, and the wait that costs nothing.
 *
 * A worker starts only when what is left of the day covers its whole
 * --spend-cap, and a running worker holds its cap back, so workers alone can
 * never take the day over the limit. The Captain's own session is counted from
 * its transcript, because it often costs more than its workers.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { atomicWriteSync } from '../../lib/fs-atomic';
import { readLedger } from '../../lib/spend-ledger';
import { SpendTracker } from './crew-local-spend';
import { captureProcessIdentity, isTrackedProcessAlive, reconcileCrewState } from './crew-local-state';
import { CrewValidationError, isActiveStatus, spendFilePath, type CrewStateFile } from './crew-local-types';

const cents = (n: number) => (n > 0 && n < 0.01 ? 'under $0.01' : `$${n.toFixed(2)}`);
const clock = (iso: string) => new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** Midnight on the owner's own clock. */
export function dayStart(now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

const limitFile = (stateDir: string) => path.join(stateDir, 'daily-limit.json');

/** The owner's limit, or null when none was set. A file that can't be read stops the start. */
export function readDailyLimit(stateDir: string): number | null {
  if (!fs.existsSync(limitFile(stateDir))) return null;
  let usd: unknown;
  try { usd = JSON.parse(fs.readFileSync(limitFile(stateDir), 'utf8')).limit_usd; } catch { /* refused below */ }
  if (typeof usd !== 'number' || !(usd > 0)) {
    throw new CrewValidationError('DAILY_LIMIT', `the daily limit in ${limitFile(stateDir)} can't be read. Ask the owner for it and save it again with gstack-crew limit --day <usd>.`);
  }
  return usd;
}

export function saveDailyLimit(stateDir: string, usd: number): void {
  if (!Number.isFinite(usd) || usd <= 0) throw new CrewValidationError('USAGE', '--day must be a number of dollars above 0');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  atomicWriteSync(limitFile(stateDir), JSON.stringify({ limit_usd: usd }) + '\n', { mode: 0o600 });
}

/** What the Captains' Claude Code sessions cost since they began to lead, today only. */
function captainUsd(sessions: NonNullable<CrewStateFile['captain_sessions']>, from: Date, env: NodeJS.ProcessEnv): number {
  const projects = path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude'), 'projects');
  if (sessions.length === 0 || !fs.existsSync(projects)) return 0;
  const tracker = new SpendTracker('claude');
  for (const { id, since } of sessions) {
    const start = Math.max(Date.parse(since), from.getTime());
    for (const project of fs.readdirSync(projects)) {
      const helpers = path.join(projects, project, id, 'subagents');
      const files = [path.join(projects, project, `${id}.jsonl`), ...(fs.existsSync(helpers) ? fs.readdirSync(helpers).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(helpers, f)) : [])];
      for (const file of files.filter((f) => fs.existsSync(f))) {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          if (!line.includes('"usage"')) continue;
          try {
            const row = JSON.parse(line);
            if (row.type === 'assistant' && Date.parse(row.timestamp) >= start) tracker.ingestLine(JSON.stringify({ type: 'assistant', message: row.message }));
          } catch { /* a line still being written */ }
        }
      }
    }
  }
  return tracker.attemptUsd();
}

export interface DayMoney { limit: number | null; workers: number; captain: number; held: number }

export function readDay(stateDir: string, state: CrewStateFile, opts: { env?: NodeJS.ProcessEnv; now?: Date; except?: string } = {}): DayMoney {
  const from = dayStart(opts.now);
  const workers = readLedger(spendFilePath(stateDir), null).settled
    .filter((row) => Date.parse(row.at) >= from.getTime())
    .reduce((sum, row) => sum + (row.usd === 'unknown' ? row.reserved_usd : row.usd), 0);
  const held = Object.values(state.lanes)
    .filter((lane) => isActiveStatus(lane.status) && lane.id !== opts.except)
    .reduce((sum, lane) => sum + Math.max(0, lane.spend_cap_usd - (lane.status === 'running' ? lane.attempt_prior_spent_usd : lane.spent_usd)), 0);
  return { limit: readDailyLimit(stateDir), workers, held, captain: captainUsd(state.captain_sessions ?? [], from, opts.env ?? process.env) };
}

const spentText = (day: DayMoney) => `${cents(day.workers + day.captain)} (workers ${cents(day.workers)}, the Captain's own session ${cents(day.captain)})`;

export function dayLine(day: DayMoney): string {
  const spent = `Spent today: ${spentText(day)}.${day.held > 0 ? ` Held back for running workers: ${cents(day.held)}.` : ''}`;
  if (day.limit === null) return `${spent} No daily limit is set for this project (gstack-crew limit --day <usd>).`;
  const left = day.limit - day.workers - day.captain - day.held;
  return `${spent} ${left >= 0 ? `Left of the ${cents(day.limit)} for today: ${cents(left)}.` : `That is ${cents(-left)} over the ${cents(day.limit)} for today.`}`;
}

/** Refuse a worker the rest of the day can't cover, before it costs anything. */
export function assertDayCovers(day: DayMoney, laneId: string, needUsd: number): void {
  if (day.limit === null) return;
  const left = day.limit - day.workers - day.captain - day.held;
  if (needUsd <= left + 1e-6) return;
  const ways = [
    ...(day.held > 0 ? ['wait for a running worker to finish'] : []),
    ...(left > 0 ? ['give this one a smaller --spend-cap'] : []),
    'ask the owner for more money today (gstack-crew limit --day <usd>)',
  ];
  throw new CrewValidationError(
    'DAILY_LIMIT',
    `Worker "${laneId}" was not started: it may spend up to ${cents(needUsd)}, and ${left > 0 ? `only ${cents(left)}` : 'nothing'} is left of the ${cents(day.limit)} for today. Spent today: ${spentText(day)}.` +
    `${day.held > 0 ? ` Held back for running workers: ${cents(day.held)}.` : ''} Ways on: ${ways.join('; ')}. The day starts again at midnight.`,
  );
}

/**
 * One Captain per project. Claude Code names its own process and session to the
 * commands it runs; a person at a terminal has neither and is never stopped. A
 * Captain whose session is closed is replaced without a question.
 */
export function claimCaptain(state: CrewStateFile, opts: { takeOver?: boolean; env?: NodeJS.ProcessEnv; now?: Date } = {}): void {
  const env = opts.env ?? process.env;
  if (env.GSTACK_CREW_WORKER) {
    throw new CrewValidationError('WORKER_STARTS_WORKER', `You are worker "${env.GSTACK_CREW_WORKER}", and only the Captain starts and steers workers. Do the work yourself, or say in your result what should be split off.`);
  }
  const pid = Number(env.CLAUDE_PID);
  const session = env.CLAUDE_CODE_SESSION_ID;
  if (!pid || !session) return;
  const now = (opts.now ?? new Date()).toISOString();
  const other = state.captain;
  if (other && other.pid !== pid && !opts.takeOver && isTrackedProcessAlive(other.pid, other.identity)) {
    const running = Object.values(state.lanes).filter((lane) => isActiveStatus(lane.status)).map((lane) => lane.id);
    throw new CrewValidationError(
      'TWO_CAPTAINS',
      `Another open Claude Code session already leads the workers in this project. It began ${clock(other.since)} and was last active ${clock(other.last_at)}; ${running.length > 0 ? `its workers now running: ${running.join(', ')}` : 'no worker is running now'}. ` +
      'Two Captains would spend the same daily money and change the same project without knowing of each other. Nothing was started or changed. ' +
      'Ask the owner which session leads: go on in the other one, close it, or, if this one shall take over with its workers, run the same command again with --take-over.',
    );
  }
  const same = other?.pid === pid;
  state.captain = { pid, identity: same ? other.identity : captureProcessIdentity(pid), since: same ? other.since : now, last_at: now };
  const sessions = (state.captain_sessions ?? []).filter((s) => Date.parse(now) - Date.parse(s.last_at) < 2 * 86_400_000 || s.id === session);
  const mine = sessions.find((s) => s.id === session);
  if (mine) mine.last_at = now;
  else sessions.push({ id: session, since: now, last_at: now });
  state.captain_sessions = sessions;
}

/** Return once every running worker is done, or as soon as one ends in any other way. No model calls. */
export async function waitForWorkers(opts: { repoRoot: string; stateDir: string; base: string; everyMs?: number }): Promise<void> {
  let watched: string[] | null = null;
  for (;;) {
    const { lanes } = reconcileCrewState(opts.stateDir, opts.repoRoot, opts.base).state;
    watched ??= Object.values(lanes).filter((lane) => isActiveStatus(lane.status)).map((lane) => lane.id);
    const open = watched.filter((id) => lanes[id] && isActiveStatus(lanes[id]!.status));
    if (open.length === 0 || watched.some((id) => lanes[id] && !isActiveStatus(lanes[id]!.status) && lanes[id]!.status !== 'completed')) return;
    await Bun.sleep(opts.everyMs ?? 3_000);
  }
}

/** What `/captain` follows on a machine without Capy: how to lead with this tool, then where the crew stands. */
export function captainGuide(opts: { bin: string; stateDir: string; status: string }): string {
  const notes = path.join(opts.stateDir, 'CREW.md');
  return `You lead this project's crew from this session. gstack-crew starts workers on this machine, each in its own copy of the project on its own branch.
Call it by its full path: ${opts.bin}

1. Save the owner's daily limit first: gstack-crew limit --day <usd>. Only the owner sets or raises it. Your CREW.md is ${notes}, outside the project; write down there what the owner said and which worker has which piece.
2. Start one worker per piece; no file belongs to two pieces:
   gstack-crew start --detach --lane <short-name> --harness claude --model <smallest that does it: haiku, sonnet or opus> --planned "<its files>" --spend-cap <usd it may cost at most> --prompt "<goal, its files, how to test, what done means>"
   A worker starts only when what is left of the day covers its whole cap. The cap is a ceiling, not the price: a small piece usually costs far less.
3. When all have started, run gstack-crew wait in the background and end your turn. It ends when every worker is done or one stopped early, and that wakes you. Looking in between costs money and changes nothing. If ending your turn would lose that wake-up, run it in the foreground.
4. A worker commits on its branch; it can't push, open a pull request or merge. So for each finished piece you read the change, test it, push the branch and open the pull request, and you land it as rule 1 says if the owner allows merging. After the last one, run the tests on the base branch. Then gstack-crew clean --finished.
5. If a worker stopped or crashed, or after a restart of yours: gstack-crew resume --detach --lane <id> goes on where it was. Never start a second worker for the same piece, and never do again what is finished below.
6. When gstack-crew refuses, tell the owner what it says before you do anything else about it. Your own session counts toward the day too, but nothing stops it: once the limit is reached, finish the landing you're in, save CREW.md and end.
7. Your last message says for each piece: done or not, where it is, and what it cost; then what the day has cost, your own session included.

WHERE THE CREW STANDS
${fs.existsSync(notes) ? `CREW.md:\n${fs.readFileSync(notes, 'utf8').trim()}\n\n` : ''}${opts.status}`;
}
