/**
 * crew-local-day — the owner's daily limit for one project, who leads its
 * workers, and the wait that costs nothing.
 *
 * A worker starts only when what is left of the day covers its whole
 * --spend-cap, and a running worker holds its cap back, so workers alone can
 * never take the day over the limit. The Captain's own session is counted from
 * its transcript, because it often costs more than its workers, and what its
 * next answers will cost is kept back, so that it hears STOP before the limit.
 */
import { spawnSync } from '../../lib/spawn-sync';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { atomicWriteSync } from '../../lib/fs-atomic';
import { newestModel } from '../../lib/model-families';
import { readLedger } from '../../lib/spend-ledger';
import { priceCodexUsage, SpendTracker } from './crew-local-spend';
import { captureProcessIdentity, isTrackedProcessAlive, mutateCrewState, reconcileCrewState } from './crew-local-state';
import { CrewValidationError, isActiveStatus, spendFilePath, type CrewStateFile, type LaneRecord, type LocalHarness } from './crew-local-types';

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

type CaptainSession = NonNullable<CrewStateFile['captain_sessions']>[number];
interface Cost { usd: number; answers: number }

const under = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).map((name) => path.join(dir, name)) : []);
const rows = function* (file: string, containing: string) {
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes(containing)) continue;
    try { yield JSON.parse(line); } catch { /* a line still being written */ }
  }
};

function claudeCost(sessions: CaptainSession[], from: Date, env: NodeJS.ProcessEnv): Cost {
  const tracker = new SpendTracker('claude');
  const answers = new Set<string>();
  for (const project of under(path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude'), 'projects'))) {
    for (const { id, since } of sessions) {
      const start = Math.max(Date.parse(since), from.getTime());
      for (const file of [path.join(project, `${id}.jsonl`), ...under(path.join(project, id, 'subagents'))]) {
        if (!file.endsWith('.jsonl') || !fs.existsSync(file)) continue;
        for (const row of rows(file, '"usage"')) {
          if (row.type !== 'assistant' || !(Date.parse(row.timestamp) >= start)) continue;
          tracker.ingestLine(JSON.stringify({ type: 'assistant', message: row.message }));
          answers.add(row.message?.id);
        }
      }
    }
  }
  return { usd: tracker.attemptUsd(), answers: answers.size };
}

/** Codex writes the running total after each answer; one file per thread, helpers' threads under the same session. */
function codexCost(sessions: CaptainSession[], from: Date, env: NodeJS.ProcessEnv): Cost {
  const cost: Cost = { usd: 0, answers: 0 };
  if (sessions.length === 0) return cost;
  const days = under(path.join(env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex'), 'sessions')).flatMap(under).flatMap(under);
  for (const file of days.flatMap(under).filter((f) => f.endsWith('.jsonl') && fs.statSync(f).mtimeMs >= from.getTime())) {
    let session: CaptainSession | undefined;
    let model: string | undefined;
    let before: Record<string, number> = {};
    for (const row of rows(file, '"type"')) {
      if (row.type === 'session_meta') session ??= sessions.find((s) => s.id === (row.payload.session_id ?? row.payload.id));
      if (!session) break;
      if (row.type === 'turn_context') model = row.payload.model;
      const total = row.payload?.type === 'token_count' ? row.payload.info?.total_token_usage : undefined;
      if (!total) continue;
      const answer = Object.fromEntries(Object.keys(total).map((k) => [k, total[k] - (before[k] ?? 0)]));
      before = total;
      const usd = Date.parse(row.timestamp) >= Math.max(Date.parse(session.since), from.getTime()) ? priceCodexUsage(answer, model) : undefined;
      if (usd !== undefined) { cost.usd += usd; cost.answers += 1; }
    }
  }
  return cost;
}

/** What it usually takes to test and land what the workers finished, and to tell the owner. */
const ANSWERS_KEPT_BACK = 4;

export interface DayMoney { limit: number | null; workers: number; captain: number; held: number; captain_next: number }

export function readDay(stateDir: string, state: CrewStateFile, opts: { env?: NodeJS.ProcessEnv; now?: Date; except?: string } = {}): DayMoney {
  const from = dayStart(opts.now);
  const workers = readLedger(spendFilePath(stateDir), null).settled
    .filter((row) => Date.parse(row.at) >= from.getTime())
    .reduce((sum, row) => sum + (row.usd === 'unknown' ? row.reserved_usd : row.usd), 0);
  const held = Object.values(state.lanes)
    .filter((lane) => isActiveStatus(lane.status) && lane.id !== opts.except)
    .reduce((sum, lane) => sum + Math.max(0, lane.spend_cap_usd - (lane.status === 'running' ? lane.attempt_prior_spent_usd : lane.spent_usd)), 0);
  // What the Captains' own sessions cost since they began to lead, today only.
  const sessions = state.captain_sessions ?? [];
  const env = opts.env ?? process.env;
  const own = [claudeCost(sessions.filter((s) => s.harness !== 'codex'), from, env), codexCost(sessions.filter((s) => s.harness === 'codex'), from, env)];
  const captain = own.reduce((sum, cost) => sum + cost.usd, 0);
  const answers = own.reduce((sum, cost) => sum + cost.answers, 0);
  return { limit: readDailyLimit(stateDir), workers, held, captain, captain_next: answers > 0 ? ANSWERS_KEPT_BACK * captain / answers : 0 };
}

const spentText = (day: DayMoney) => `${cents(day.workers + day.captain)} (workers ${cents(day.workers)}, the Captain's own session ${cents(day.captain)})`;

export function dayLine(day: DayMoney): string {
  const spent = `Spent today: ${spentText(day)}.${day.held > 0 ? ` Held back for running workers: ${cents(day.held)}.` : ''}`;
  if (day.limit === null) return `${spent} No daily limit is set for this project (gstack-crew limit --day <usd>).`;
  const left = day.limit - day.workers - day.captain - day.held;
  const line = `${spent} ${left >= 0 ? `Left of the ${cents(day.limit)} for today: ${cents(left)}.` : `That is ${cents(-left)} over the ${cents(day.limit)} for today.`}`;
  if (left + day.held > day.captain_next) return line;
  return `${line}\nSTOP: the Captain's next few answers usually cost about ${cents(day.captain_next)}${left + day.held > 0 ? ', which would take the day over the limit' : ''}. Start nothing and land nothing more. Tell the owner now what is done, what isn't, and how much more would finish it, and go on only when they raise the limit. Finished work stays safe on its branches.`;
}

/** Refuse a worker the rest of the day can't cover, before it costs anything. */
export function assertDayCovers(day: DayMoney, laneId: string, needUsd: number): void {
  if (day.limit === null) return;
  const left = day.limit - day.workers - day.captain - day.held - day.captain_next;
  if (needUsd <= left + 1e-6) return;
  const ways = [
    ...(day.held > 0 ? ['wait for a running worker to finish'] : []),
    ...(left > 0 ? ['give this one a smaller --spend-cap'] : []),
    'ask the owner for more money today (gstack-crew limit --day <usd>)',
  ];
  throw new CrewValidationError(
    'DAILY_LIMIT',
    `Worker "${laneId}" was not started: it may spend up to ${cents(needUsd)}, and ${left > 0 ? `only ${cents(left)}` : 'nothing'} is left of the ${cents(day.limit)} for today. Spent today: ${spentText(day)}.` +
    `${day.held > 0 ? ` Held back for running workers: ${cents(day.held)}.` : ''}${day.captain_next > 0 ? ` Kept back for your own next answers: ${cents(day.captain_next)}.` : ''} Ways on: ${ways.join('; ')}. The day starts again at midnight.`,
  );
}

const HARNESS_NAME: Record<LocalHarness, string> = { claude: 'Claude Code', codex: 'Codex' };
export interface CaptainSelf { harness: LocalHarness; session: string; pid: number | null }

function parentOf(pid: number): { ppid: number; name: string } | null {
  if (process.platform === 'win32') return null;
  const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(spawnSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 }).stdout ?? '');
  return m ? { ppid: Number(m[1]), name: path.basename(m[2]!) } : null;
}

/**
 * The session that runs this command, or null for a person at a terminal.
 * Claude Code names its process and session, Codex only its session, so its
 * process is looked for among this command's parents. When one was started from
 * inside the other, the nearer one leads.
 */
export function captainSelf(env: NodeJS.ProcessEnv = process.env): CaptainSelf | null {
  const claude: CaptainSelf | null = Number(env.CLAUDE_PID) && env.CLAUDE_CODE_SESSION_ID
    ? { harness: 'claude', session: env.CLAUDE_CODE_SESSION_ID, pid: Number(env.CLAUDE_PID) } : null;
  const codex = env.CODEX_SESSION_ID || env.CODEX_THREAD_ID;
  if (!codex) return claude;
  for (let pid = process.ppid; pid > 1;) {
    if (pid === claude?.pid) return claude;
    const at = parentOf(pid);
    if (!at) break;
    if (/^codex(\.exe)?$/.test(at.name)) return { harness: 'codex', session: codex, pid };
    pid = at.ppid;
  }
  return claude ?? { harness: 'codex', session: codex, pid: null };
}

/**
 * One Captain per project. A person at a terminal is never stopped, and a
 * Captain whose session is closed is replaced without a question.
 */
export function claimCaptain(state: CrewStateFile, opts: { takeOver?: boolean; env?: NodeJS.ProcessEnv; now?: Date } = {}): void {
  const env = opts.env ?? process.env;
  if (env.GSTACK_CREW_WORKER) {
    throw new CrewValidationError('WORKER_STARTS_WORKER', `You are worker "${env.GSTACK_CREW_WORKER}", and only the Captain starts and steers workers. Do the work yourself, or say in your result what should be split off.`);
  }
  const self = captainSelf(env);
  if (!self) return;
  const { pid, session, harness } = self;
  const at = opts.now ?? new Date();
  const now = at.toISOString();
  const other = state.captain;
  if (other && other.pid !== pid && !opts.takeOver && isTrackedProcessAlive(other.pid, other.identity)) {
    const running = Object.values(state.lanes).filter((lane) => isActiveStatus(lane.status)).map((lane) => lane.id);
    const minutes = Math.max(1, Math.round((at.getTime() - Date.parse(other.since)) / 60_000));
    const since = `since ${clock(other.since)} (${minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 60)} hours`} ago)`;
    throw new CrewValidationError(
      'TWO_CAPTAINS',
      `Another open ${HARNESS_NAME[other.harness ?? 'claude']} session has led the workers in this project ${since}. It was last active ${clock(other.last_at)}; ${running.length > 0 ? `its workers now running: ${running.join(', ')}` : 'no worker is running now'}. ` +
      'Two Captains would spend the same daily money and change the same project without knowing of each other. Nothing was started or changed. ' +
      `Tell the owner that another session leads ${since} and what it has running, then ask which one goes on: the other one, or this one, which takes over its workers when you run the same command again with --take-over.`,
    );
  }
  if (pid) {
    const same = other?.pid === pid;
    state.captain = { pid, identity: same ? other.identity : captureProcessIdentity(pid), harness, since: same ? other.since : now, last_at: now };
  }
  const sessions = (state.captain_sessions ?? []).filter((s) => at.getTime() - Date.parse(s.last_at) < 2 * 86_400_000 || s.id === session);
  const mine = sessions.find((s) => s.id === session);
  if (mine) mine.last_at = now;
  else sessions.push({ id: session, harness, since: now, last_at: now });
  state.captain_sessions = sessions;
}

/** Ended without finishing, and not because someone stopped it with `gstack-crew stop`. */
const endedEarly = (lane: LaneRecord): boolean => ['failed', 'crashed', 'stopped'].includes(lane.status) && lane.stop_reason !== 'stopped';

/**
 * Return once every running worker is done, or as soon as one ends in any other way. A worker that ended early
 * before this wait began counts too, unless an earlier wait already returned with it. No model calls.
 */
export async function waitForWorkers(opts: { repoRoot: string; stateDir: string; base: string; everyMs?: number }): Promise<void> {
  const look = () => reconcileCrewState(opts.stateDir, opts.repoRoot, opts.base).state.lanes;
  let lanes = look();
  const early = Object.values(lanes).some((lane) => endedEarly(lane) && lane.told_attempt !== lane.attempts);
  const watched = Object.values(lanes).filter((lane) => isActiveStatus(lane.status)).map((lane) => lane.id);
  while (!early) {
    const now = watched.map((id) => lanes[id]).filter((lane) => lane !== undefined);
    if (now.every((lane) => !isActiveStatus(lane.status)) || now.some((lane) => !isActiveStatus(lane.status) && lane.status !== 'completed')) break;
    await Bun.sleep(opts.everyMs ?? 3_000);
    lanes = look();
  }
  if (Object.values(lanes).some(endedEarly)) mutateCrewState(opts.stateDir, opts.repoRoot, opts.base, (s) => {
    for (const lane of Object.values(s.lanes)) if (endedEarly(lane)) lane.told_attempt = lane.attempts;
  });
}

/** What `/captain` follows on a machine without Capy: how to lead with this tool, then where the crew stands. */
export function captainGuide(opts: { bin: string; stateDir: string; status: string; self?: CaptainSelf | null }): string {
  const notes = path.join(opts.stateDir, 'CREW.md');
  const codex = opts.self?.harness === 'codex';
  const unseen = !opts.self
    ? "gstack-crew can't tell which session you are. Say so to the owner before anything starts: the daily limit holds for the workers, your own session comes on top uncounted, and a second Captain in this project isn't noticed.\n"
    : opts.self.pid === null ? "gstack-crew can't find your process here. Tell the owner before anything starts that a second Captain in this project isn't noticed.\n" : '';
  return `You lead this project's crew from this session. gstack-crew starts workers on this machine, each in its own copy of the project on its own branch.
Call it by its full path: ${opts.bin}
${unseen}
1. Save the owner's daily limit first: gstack-crew limit --day <usd>. Only the owner sets or raises it. Your CREW.md is ${notes}, outside the project; write down there what the owner said and which worker has which piece.
2. Start one worker per piece; no file belongs to two pieces:
   gstack-crew start --detach --lane <short-name> --harness ${codex ? `codex --model <smallest that does it: ${newestModel('luna')} or ${newestModel('astra')}>` : 'claude --model <smallest that does it: haiku, sonnet or opus>'} --planned "<its files>" --spend-cap <usd it may cost at most> --prompt "<goal, its files, how to test, what done means>"
   A worker starts only when what is left of the day covers its whole cap. The cap is a ceiling, not the price: a small piece usually costs far less.
${codex ? `3. When all have started, run gstack-crew wait and stay with that one command until it ends: every worker is done or one stopped early. Codex isn't woken by a finished command, so don't end your turn, and don't look in between.
4. A worker can't commit, push, open a pull request or merge. So for each finished piece you read the change in its worktree, test it, commit it there,` : `3. When all have started, run gstack-crew wait in the background and end your turn. It ends when every worker is done or one stopped early, and that wakes you. Looking in between costs money and changes nothing. If ending your turn would lose that wake-up, run it in the foreground.
4. A worker commits on its branch; it can't push, open a pull request or merge. So for each finished piece you read the change, test it,`} push the branch and open the pull request, and you land it as rule 1 says if the owner allows merging. After the last one, run the tests on the base branch. Then gstack-crew clean --finished.
5. If a worker stopped or crashed, or after a restart of yours: gstack-crew resume --detach --lane <id> goes on where it was. Never start a second worker for the same piece, and never do again what is finished below.
6. When gstack-crew refuses or prints STOP, tell the owner what it says before you do anything else about it. Your own session counts toward the day too, but gstack-crew sees it only when you run one of its commands: run gstack-crew status before each landing.
7. Your last message says for each piece: done or not, where it is, and what it cost; then what the day has cost, your own session included.

WHERE THE CREW STANDS
${fs.existsSync(notes) ? `CREW.md:\n${fs.readFileSync(notes, 'utf8').trim()}\n\n` : ''}${opts.status}`;
}
