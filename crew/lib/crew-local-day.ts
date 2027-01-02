/**
 * crew-local-day — the owner's daily limit for one project, who leads its
 * workers, and the wait that costs nothing.
 *
 * A worker starts only when what is left of the day covers its whole
 * --spend-cap, and a running worker holds its cap back, so workers alone can
 * never take the day over the limit. The Captain's own session is counted from
 * its transcript, because it often costs more than its workers, and what its
 * next answers will cost is kept back, so that it hears STOP before the limit
 * and can still say no to one more job.
 */
import { spawnSync } from '../../lib/spawn-sync';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { atomicWriteSync } from '../../lib/fs-atomic';
import { newestModel } from '../../lib/model-families';
import { readLedger } from '../../lib/spend-ledger';
import { codexDayDirs, priceClaudeUsage, priceCodexUsage, SpendTracker } from './crew-local-spend';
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
/** What Captains' sessions cost, what to keep back for the last one's next answers, and when it last answered. */
interface Cost { usd: number; keep: number; at: number }

const under = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).map((name) => path.join(dir, name)) : []);
const rows = function* (file: string, containing: string) {
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes(containing)) continue;
    try { yield JSON.parse(line); } catch { /* a line still being written */ }
  }
};
const claudeDir = (env: NodeJS.ProcessEnv) => env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');
const codexFiles = (env: NodeJS.ProcessEnv) => codexDayDirs(env).flatMap(under).filter((f) => f.endsWith('.jsonl'));

/** What it usually takes to land what the workers finished, tell the owner, and say no to one more job. */
const ANSWERS_KEPT_BACK = 4;
const TURNS_KEPT_BACK = 2;
/** One Captain's answer: the mean of 200 in 24 of its sessions. */
const USUAL_ANSWER = { fresh: 2_200, output: 675 };
/** In Codex, where answers are shorter: the mean of 91 in nine sessions was 514 and 119. */
const USUAL_CODEX_ANSWER = { fresh: 700, output: 200 };

/**
 * Calls Claude Code makes for itself and leaves out of its session file: a guess at the owner's next message after
 * each turn, and the summary when it compacts. A guess reads the whole conversation from the cache; the sizes are
 * what it really sent.
 */
const guess = (usage: Record<string, number>) => ({
  input_tokens: 540, output_tokens: 15, cache_creation_input_tokens: usage.output_tokens ?? 0,
  cache_read_input_tokens: (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
});

function guessesNextMessage(env: NodeJS.ProcessEnv): boolean {
  if (['0', 'false'].includes(env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION ?? '')) return false;
  try { return JSON.parse(fs.readFileSync(path.join(claudeDir(env), 'settings.json'), 'utf8')).promptSuggestionEnabled !== false; } catch { return true; }
}

/** A session leads from the owner's message that led to its first command: the answers in between are part of the work too. */
function leadsFrom(since: string, file: string | undefined, containing: string, owner: (row: any) => boolean): number {
  const first = Date.parse(since);
  let from = first;
  if (file && fs.existsSync(file)) {
    for (const row of rows(file, containing)) {
      const at = Date.parse(row.timestamp);
      if (at > first) break;
      if (at && owner(row)) from = at;
    }
  }
  return from;
}
const ownerWrote = (row: any): boolean => row.type === 'user' && !row.isMeta && !row.message?.content?.some?.((block: { type: string }) => block.type === 'tool_result');

function claudeCost(sessions: CaptainSession[], from: Date, env: NodeJS.ProcessEnv): Cost {
  const cost: Cost = { usd: 0, keep: 0, at: 0 };
  const guesses = guessesNextMessage(env);
  for (const project of under(path.join(claudeDir(env), 'projects'))) {
    for (const { id, since } of sessions) {
      const main = path.join(project, `${id}.jsonl`);
      const start = Math.max(leadsFrom(since, main, '"user"', ownerWrote), from.getTime());
      const whole = new SpendTracker('claude'), counted = new SpendTracker('claude');
      let unseenWhole = 0, unseenCounted = 0;
      const unseen = (usage: Record<string, number>, model: string | undefined, counts: boolean) => {
        const usd = priceClaudeUsage(usage, model) ?? 0;
        unseenWhole += usd;
        if (counts) unseenCounted += usd;
      };
      for (const file of [...under(path.join(project, id, 'subagents')), main]) {
        if (!file.endsWith('.jsonl') || !fs.existsSync(file)) continue;
        const seen = new Set<string>();
        let at = 0;
        let model: string | undefined;
        for (const row of rows(file, '"type"')) {
          at = Date.parse(row.timestamp) || at;
          if (file === main && row.type === 'cost-state' && row.totalCostUSD > 0) {
            // Written when a session closes: its true total so far, so what was only worked out gives way to it.
            const off = Math.max(0, row.totalCostUSD - whole.attemptUsd()) - unseenWhole;
            unseenWhole += off;
            if (at >= start) unseenCounted = Math.max(0, unseenCounted + off);
          }
          if (file === main && row.subtype === 'compact_boundary') {
            unseen({ cache_read_input_tokens: row.compactMetadata?.preTokens ?? 0, output_tokens: row.compactMetadata?.postTokens ?? 0 }, model, at >= start);
          }
          const usage = row.type === 'assistant' ? row.message?.usage : undefined;
          if (!usage) continue;
          model = row.message.model;
          const line = JSON.stringify({ type: 'assistant', message: row.message });
          whole.ingestLine(line);
          if (at >= start) counted.ingestLine(line);
          if (file !== main) continue;
          if (guesses && row.message.stop_reason === 'end_turn' && !seen.has(row.message.id)) unseen(guess(usage), model, at >= start);
          seen.add(row.message.id);
          if (at < Math.max(start, cost.at)) continue;
          // The next answers read the whole conversation again, at the cache's price where there is one.
          const context = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'].reduce((sum, k) => sum + (usage[k] ?? 0), 0);
          const cached = (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) > 0;
          const answer = priceClaudeUsage(cached
            ? { cache_read_input_tokens: context, cache_creation_input_tokens: USUAL_ANSWER.fresh, output_tokens: USUAL_ANSWER.output }
            : { input_tokens: context + USUAL_ANSWER.fresh, output_tokens: USUAL_ANSWER.output }, model) ?? 0;
          cost.at = at;
          cost.keep = ANSWERS_KEPT_BACK * answer + (guesses ? TURNS_KEPT_BACK * (priceClaudeUsage(guess(usage), model) ?? 0) : 0);
        }
      }
      cost.usd += counted.attemptUsd() + unseenCounted;
    }
  }
  return cost;
}

/** Claude Code writes an answer down a moment after the command in it has begun to run. Wait for it, so that it counts. */
export function waitForOwnAnswer(env: NodeJS.ProcessEnv = process.env): void {
  const self = captainSelf(env);
  if (self?.harness !== 'claude') return;
  const file = under(path.join(claudeDir(env), 'projects')).map((dir) => path.join(dir, `${self.session}.jsonl`)).find((f) => fs.existsSync(f));
  for (let tries = 0; file && tries < 20; tries++) {
    const text = fs.readFileSync(file, 'utf8');
    if (text.lastIndexOf('"type":"assistant"') >= text.lastIndexOf('"type":"user"')) return;
    Bun.sleepSync(100);
  }
}

/** Codex writes the running total after each answer; one file per thread, helpers' threads under the same session. */
function codexCost(sessions: CaptainSession[], from: Date, env: NodeJS.ProcessEnv): Cost {
  const cost: Cost = { usd: 0, keep: 0, at: 0 };
  if (sessions.length === 0) return cost;
  const starts = new Map(sessions.map((s) => [s.id, leadsFrom(s.since, codexFiles(env).find((f) => f.endsWith(`${s.id}.jsonl`)), '"task_started"', (row) => row.payload?.type === 'task_started')]));
  for (const file of codexFiles(env).filter((f) => fs.statSync(f).mtimeMs >= from.getTime())) {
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
      const at = Date.parse(row.timestamp);
      const usd = at >= Math.max(starts.get(session.id)!, from.getTime()) ? priceCodexUsage(answer, model) : undefined;
      if (usd === undefined) continue;
      cost.usd += usd;
      if (at < cost.at || !file.endsWith(`${session.id}.jsonl`)) continue;
      // The next answers read the whole conversation again, from the cache. The first ones cost more: they filled it.
      const context = (answer.input_tokens ?? 0) + (answer.output_tokens ?? 0);
      cost.at = at;
      cost.keep = ANSWERS_KEPT_BACK * (priceCodexUsage({ input_tokens: context + USUAL_CODEX_ANSWER.fresh, cached_input_tokens: context, output_tokens: USUAL_CODEX_ANSWER.output }, model) ?? 0);
    }
  }
  return cost;
}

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
  return { limit: readDailyLimit(stateDir), workers, held, captain, captain_next: own.reduce((a, b) => (b.at > a.at ? b : a)).keep };
}

const spentText = (day: DayMoney) => `${cents(day.workers + day.captain)} (workers ${cents(day.workers)}, the Captain's own session ${cents(day.captain)})`;

export function dayLine(day: DayMoney): string {
  const spent = `Spent today: ${spentText(day)}.${day.held > 0 ? ` Held back for running workers: ${cents(day.held)}.` : ''}`;
  if (day.limit === null) return `${spent} No daily limit is set for this project (gstack-crew limit --day <usd>).`;
  const left = day.limit - day.workers - day.captain - day.held;
  const line = `${spent} ${left >= 0 ? `Left of the ${cents(day.limit)} for today: ${cents(left)}.` : `That is ${cents(-left)} over the ${cents(day.limit)} for today.`}`;
  if (left + day.held > day.captain_next) {
    const room = left - day.captain_next;
    return day.captain_next > 0 ? `${line} New workers can have ${room > 0 ? cents(room) : 'nothing'} of that; the rest is kept for the Captain's next answers.` : line;
  }
  return `${line}\nSTOP: the Captain's next few answers usually cost about ${cents(day.captain_next)}${left + day.held > 0 ? ', which would take the day over the limit' : ''}. Start nothing and land nothing more. Tell the owner now, in a few short lines, what is done, what isn't, and how much more would finish it, and go on only when they raise the limit. If they ask for more before that, say no in two or three lines and plan nothing: that answer costs money too. Finished work stays safe on its branches.`;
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

/** With nothing running and nothing done for this long, the other Captain has gone quiet. */
const QUIET_MS = 10 * 60_000;

/** When the other Captain last did something, and whether Claude Code says that its session is at work right now. */
function lastSign(other: NonNullable<CrewStateFile['captain']>, state: CrewStateFile, env: NodeJS.ProcessEnv): { at: number; busy: boolean } {
  const id = state.captain_sessions?.find((s) => s.last_at === other.last_at)?.id;
  const files = !id ? [] : other.harness === 'codex'
    ? codexFiles(env).filter((f) => f.endsWith(`${id}.jsonl`))
    : under(path.join(claudeDir(env), 'projects')).map((dir) => path.join(dir, `${id}.jsonl`)).filter((f) => fs.existsSync(f));
  let busy = false;
  try { busy = JSON.parse(fs.readFileSync(path.join(claudeDir(env), 'sessions', `${other.pid}.json`), 'utf8')).status === 'busy'; } catch { /* Codex, or an older Claude Code */ }
  return { at: Math.max(Date.parse(other.last_at), ...files.map((f) => fs.statSync(f).mtimeMs)), busy };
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
    const ago = (then: number) => {
      const minutes = Math.max(1, Math.round((at.getTime() - then) / 60_000));
      return `(${minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 60)} hours`} ago)`;
    };
    const since = `since ${clock(other.since)} ${ago(Date.parse(other.since))}`;
    const last = lastSign(other, state, env);
    const atWork = running.length > 0 || last.busy || at.getTime() - last.at < QUIET_MS;
    throw new CrewValidationError(
      'TWO_CAPTAINS',
      `Another open ${HARNESS_NAME[other.harness ?? 'claude']} session has led the workers in this project ${since}. It ${atWork ? 'is still at work' : 'has gone quiet'}: it was last active ${clock(new Date(last.at).toISOString())} ${ago(last.at)}; ${running.length > 0 ? `its workers now running: ${running.join(', ')}` : 'no worker is running now'}. ` +
      'Two Captains would spend the same daily money and change the same project without knowing of each other. Nothing was started or changed. ' +
      `Tell the owner that another session leads ${since}, what it has running and when it was last active, then ask which one goes on: the other one, or this one, which takes over its workers when you run the same command again with --take-over. ` +
      `Recommend ${atWork ? 'leaving the job to the other one, which is still at work' : 'taking over here, because the other one has gone quiet'}.`,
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
export async function waitForWorkers(opts: { repoRoot: string; stateDir: string; base: string; first?: boolean; everyMs?: number }): Promise<void> {
  const look = () => reconcileCrewState(opts.stateDir, opts.repoRoot, opts.base).state.lanes;
  let lanes = look();
  const untold = (lane: LaneRecord) => lane.told_attempt !== lane.attempts && (endedEarly(lane) || lane.status === 'completed');
  const early = Object.values(lanes).some((lane) => untold(lane) && (opts.first || endedEarly(lane)));
  const watched = Object.values(lanes).filter((lane) => isActiveStatus(lane.status)).map((lane) => lane.id);
  while (!early) {
    const now = watched.map((id) => lanes[id]).filter((lane) => lane !== undefined);
    if (now.every((lane) => !isActiveStatus(lane.status)) || now.some((lane) => !isActiveStatus(lane.status) && (opts.first || lane.status !== 'completed'))) break;
    await Bun.sleep(opts.everyMs ?? 3_000);
    lanes = look();
  }
  if (Object.values(lanes).some(untold)) mutateCrewState(opts.stateDir, opts.repoRoot, opts.base, (s) => {
    for (const seen of Object.values(lanes)) {
      const lane = s.lanes[seen.id];
      if (untold(seen) && lane?.run_id === seen.run_id && lane.attempts === seen.attempts) lane.told_attempt = seen.attempts;
    }
  });
}

/** What `/captain` follows on a machine without Capy: how to lead with this tool, then where the crew stands. */
export function captainGuide(opts: { bin: string; stateDir: string; status: string; self?: CaptainSelf | null; workers?: boolean }): string {
  const notes = path.join(opts.stateDir, 'CREW.md');
  const codex = opts.self?.harness === 'codex';
  const unseen = !opts.self
    ? "gstack-crew can't tell which session you are. Say so to the owner before anything starts: the daily limit holds for the workers, your own session comes on top uncounted, and a second Captain in this project isn't noticed.\n"
    : opts.self.pid === null ? "gstack-crew can't find your process here. Tell the owner before anything starts that a second Captain in this project isn't noticed.\n" : '';
  const livePage = [...(codex ? ['.agents/skills/gstack-ship'] : []), 'ship'].map((dir) => path.resolve(import.meta.dir, '../..', dir, 'SKILL.md')).find((file) => fs.existsSync(file));
  return `You lead this project's work from this session, from the goal to the finished result. Call gstack-crew by its full path: ${opts.bin}
${unseen}
1. Only the owner says what it may cost, whether you may merge, and whether you may put it live. What they said counts for the whole goal: never ask again. Ask for what's missing once, in one message. Without a yes to merging, green pull requests are your result; without a yes to going live, "merged, not live" is. If a merge here goes live by itself and they only allowed merging, tell them before the first one.
   Save the amount first: gstack-crew limit --day <usd>. Only the owner sets or raises it; if it is for the whole goal, save what is left of it each day. Write what they said into ${notes}.
2. Do no more than the goal needs. One small piece: do it yourself, test it, open its pull request and land it as rule 1 says. For more than one piece run gstack-crew captain --workers first. A backlog of more than three tickets, unless each is only a few lines: then read gstack-crew backlog too, and work from its board with one worker per ticket. /review only for harm that can't be undone; no other planning or review skill.
3. If you may go live: after the last merge read ${livePage ?? 'the ship page of gstack'} and follow it from its part "Release" on, one release for everything. You're done when you have used every changed thing where its users use it, right after the release and again ten minutes later.
4. Run gstack-crew status before each landing, before the release and before those ten minutes: that is when it counts your own session. When it refuses or prints STOP, tell the owner what it says before anything else. Don't wait then: say that the second look is missing and how they can do it.${codex ? '' : " Its count can be a little low; the owner's /cost is exact."}
5. Your last message says for each piece: done or not, where it is (live and used, merged, or a pull request) and what it cost; then what the day has cost, your own session included.
${opts.workers ? `\n${workersGuide(codex)}\n` : ''}
WHERE THE CREW STANDS
${fs.existsSync(notes) ? `CREW.md:\n${fs.readFileSync(notes, 'utf8').trim()}\n\n` : ''}${opts.status}`;
}

/** The rest of it, for a goal that needs workers. */
export function workersGuide(codex: boolean): string {
  return `WORKERS: gstack-crew starts them on this machine, each in its own copy of the project on its own branch. Without an amount from the owner, start none.
6. One worker per piece; no file belongs to two pieces. Write into CREW.md which worker has which piece. Pieces that build on each other: write their order there too, start each when what it needs is merged, and change the plan when a result shows it was wrong. Some of it for another machine: gstack-crew backlog says how.
   gstack-crew start --detach --lane <short-name> --harness ${codex ? `codex --model <smallest that does it: ${newestModel('luna')} or ${newestModel('astra')}>` : 'claude --model <smallest that does it: haiku, sonnet or opus>'} --planned "<its files>" --spend-cap <usd it may cost at most> --prompt "<goal, its files, how to test, what done means>"
   A worker starts only when what is left of the day covers its whole cap. The cap is a ceiling, not the price: a small piece usually costs far less.
${codex ? `7. When all have started, run gstack-crew wait and stay with that one command until it ends: every worker is done or one stopped early. Codex isn't woken by a finished command, so don't end your turn, and don't look in between.` : `7. When all have started, run gstack-crew wait in the background and end your turn. It ends when every worker is done or one stopped early, and that wakes you. Looking in between costs money and changes nothing. If ending your turn would lose that wake-up, run it in the foreground.`} If another piece waits for one that is running, use gstack-crew wait --first: it ends when one worker is done.
${codex ? `8. A worker can't commit, push, open a pull request or merge. So for each finished piece you read the change in its worktree, test it, commit it there,` : `8. A worker commits on its branch; it can't push, open a pull request or merge. So for each finished piece you read the change, test it,`} push the branch and open the pull request, and you land it as rule 1 says if the owner allows merging. After the last one, run the tests on the base branch and use what changed there once. Then gstack-crew clean --finished.
9. If a worker stopped or crashed, or after a restart of yours: gstack-crew resume --detach --lane <id> goes on where it was. Never start a second worker for the same piece, and never do again what is finished.
10. When the owner asks for more work, run gstack-crew status alone first, and plan only if it leaves money for new workers: a plan costs money too.`;
}
