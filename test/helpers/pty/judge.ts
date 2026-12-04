/**
 * LLM judge for PTY state and snapshot logging. Moved from claude-pty-runner.ts.
 * Import through test/helpers/claude-pty-runner.ts from tests; pty/ modules import siblings directly.
 */
import * as fs from 'node:fs';
import { resolveEvalModel } from '../../../lib/eval-model';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolveClaudeBinary } from './binary';
import { TURN_DONE_RE, idleTurnEnd, stripAnsi } from './screen';

// ────────────────────────────────────────────────────────────────────────────
// LLM judge — "is the model waiting for user input, working, or hung?"
//
// Regex detectors (isNumberedOptionListVisible, isProseAUQVisible) are fast
// and deterministic but brittle to PTY rendering quirks (cursor-positioning
// escapes that collapse multi-line option lists onto a single logical line).
// When they miss, the polling loop times out at the full budget — even
// though the model is correctly surfacing a question via a format the regex
// can't reassemble.
//
// This LLM judge takes a TTY snapshot and answers a trichotomy:
//   - 'waiting'  — agent surfaced a question/options, sitting at input prompt
//   - 'working'  — agent is still generating (spinner, tool calls, "Musing")
//   - 'hung'     — agent stopped without surfacing anything (rare)
//
// Used by polling loops as a fallback after N seconds with no terminal
// classification. On 'waiting' verdict, return outcome='asked' early.
//
// Cost: ~$0.0005 per call using claude haiku 5.5 (the warmup default). Cached by snapshot hash so
// identical TTY frames don't re-charge. All verdicts logged to
// ~/.gstack/analytics/pty-judge.jsonl for offline analysis.
// ────────────────────────────────────────────────────────────────────────────


export interface PtyStateVerdict {
  state: 'waiting' | 'working' | 'hung' | 'unknown';
  reasoning: string;
  /** SHA-1 of the normalized snapshot input (for caching/dedup). */
  hash: string;
  /** Wall time (ms) the judge call took. */
  elapsedMs: number;
}

const PTY_VERDICT_CACHE = new Map<string, PtyStateVerdict>();

/** Reset the in-process PTY verdict cache between deterministic unit tests. */
export function clearPtyJudgeCacheForTests(): void {
  PTY_VERDICT_CACHE.clear();
}

/**
 * Persist a verdict (or snapshot dump) to the analytics JSONL log.
 * Best-effort — failures (disk full, permission denied, etc.) are swallowed
 * so the harness never fails on logging.
 */
function logPtyJudge(record: Record<string, unknown>): void {
  try {
    const dir = `${process.env.HOME}/.gstack/analytics`;
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(`${dir}/pty-judge.jsonl`, JSON.stringify(record) + '\n');
  } catch {
    /* best-effort */
  }
}

/**
 * Snapshot dump for postmortem debugging when GSTACK_PTY_LOG=1.
 * Writes the last 4KB of visible TTY plus context to
 * ~/.gstack/analytics/pty-snapshots/<testName>-<elapsed>ms.txt.
 */
export function logPtySnapshot(visible: string, ctx: { testName: string; elapsedMs: number; tag?: string }): void {
  if (process.env.GSTACK_PTY_LOG !== '1') return;
  try {
    const dir = `${process.env.HOME}/.gstack/analytics/pty-snapshots`;
    fs.mkdirSync(dir, { recursive: true });
    const tag = ctx.tag ? `-${ctx.tag}` : '';
    const file = `${dir}/${ctx.testName}-${ctx.elapsedMs}ms${tag}.txt`;
    fs.writeFileSync(
      file,
      `# testName: ${ctx.testName}\n# elapsedMs: ${ctx.elapsedMs}\n# tag: ${ctx.tag ?? ''}\n# visible.length: ${visible.length}\n\n${visible.slice(-4096)}`,
    );
  } catch {
    /* best-effort */
  }
}

/**
 * Ask Claude Haiku 4.5 to classify a TTY snapshot as waiting/working/hung.
 *
 * Implementation: spawns `claude -p --model <resolveEvalModel("warmup"), claude-haiku-5-5 by default>` synchronously
 * with the prompt piped via stdin. Uses subscription auth (no API key env
 * required). 30-second timeout; returns 'unknown' on any failure mode
 * (timeout, malformed JSON, missing claude binary). Asynchronous: a PTY
 * session sharing this process (bun --concurrent) keeps reading its terminal
 * and running its close deadlines while the judge waits.
 *
 * Cache: identical snapshot hashes return the cached verdict without
 * re-calling. Cache lives in-process; resets between test runs.
 */
export interface PreparedJudgeSnapshot {
  /** Normalized terminal text (up to last 4KB) sent to the LLM judge. */
  snapshot: string;
  /** Matched Claude Code completed-turn footer when sitting idle at `❯`, else null. */
  completedTurn: string | null;
  /** Public API error line captured inside the completed turn, if any. */
  apiError: string | null;
}

/** Strip known Ink TUI chrome prefixes glued onto an assistant response line by cursor-reposition redraws. */
function stripLeadingInkChrome(line: string): string {
  let out = line;
  const prefixRe = /^[ \t]*(?:⏸[ \t]*plan[ \t]*mode[ \t]*on[^\n●⏺]{0,80}?esc[ \t]*to[ \t]*interrupt(?:[ \t]*·[ \t]*←[ \t]*for[ \t]*agents)?|esc[ \t]*to[ \t]*interrupt(?:[ \t]*·[ \t]*←[ \t]*for[ \t]*agents)?|[◐◑●○][ \t]*(?:low|medium|high)[ \t]*·[ \t]*\/effort|⎿[ \t]*Tip:[^\n●⏺]{0,160}|[✻✶✳✢✽][ \t]*[A-Za-z]{0,24}…(?:[ \t]*\([^)\n●⏺]{1,80}\)|[ \t]*\d*[ \t]*[↓↑][ \t]*[\d.]+k?[ \t]*tokens(?:[ \t]*·[ \t]*(?:still[ \t]+)?thinking)?|[ \t]*(?:still[ \t]+)?thinking\)?)?)[ \t]*(?=[●⏺])/iu;
  for (let i = 0; i < 4; i++) {
    const next = out.replace(prefixRe, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Pre-completion TUI spinner/redraw chrome that is purely historical once a turn finishes. */
function isPreCompletionNoiseLine(raw: string, beforeFinalResponse = false): boolean {
  const l = raw.trim();
  if (!l) return false;
  if (/^[✻✶✳✢✽*·\s]*[a-zA-Z0-9…]{0,6}(?:still[ \t]+)?thinking\)?$/i.test(l)) return true;
  if (/^[✻✶✳✢✽*·][ \t]*[A-Za-z]{0,24}…(?:[ \t\d]*|[ \t]*\([\d.a-zA-Z·↓↑, \t]{1,64}\)|[ \t]*\d*[ \t]*[↓↑][ \t]*[\d.]+k?[ \t]*tokens(?:[ \t]*·[ \t]*(?:still[ \t]+)?(?:thinking|thought))?\)?|[ \t]*(?:still[ \t]+)?thinking\)?)$/u.test(l)) return true;
  if (/^[A-Z]?[a-z]{0,24}…(?:\d+|[ \t]*\([\d.a-zA-Z·↓↑, \t]{1,64}\)|[ \t]*\d+[hms](?:[ \t]*\d+[ms])?[ \t]*·[ \t]*[↓↑]?[ \t]*[\d.]+k?[ \t]*tokens(?:[ \t]*·[ \t]*(?:still[ \t]+)?(?:thinking|thought))?\)?)$/u.test(l)) return true;
  if (beforeFinalResponse && /^[A-Z][a-z]{2,24}…$/u.test(l)) return true;
  if (/^[✻✶✳✢✽*·\s]*(?:\(?\d+[hms](?:[ \t]*\d+[ms])?(?:[ \t]*·[ \t]*(?:[↓↑][ \t]*[\d.]+k?[ \t]*tokens|(?:still[ \t]+)?thinking|thought(?:[ \t]+for[ \t]+\d+\S*)?))+\)?|thought[ \t]+for[ \t]+\d+[hms]\S*\)?|[↓↑][ \t]*[\d.]+k?[ \t]*tokens(?:[ \t]*·[ \t]*(?:still[ \t]+)?(?:thinking|thought))?\)?|\d+[ \t]+tokens[ \t]*·[ \t]*(?:thought(?:[ \t]+for[ \t]+\d+\S*)?|thinking)\)?|\d+[hms]…)$/i.test(l)) return true;
  if (/^·[ \t]*(?:[a-z]?\(\d+[hms][ \t]*·[ \t]*)?(?:still[ \t]+)?thinking\)?$/i.test(l)) return true;
  if (/^(?:esc[ \t]*to[ \t]*interrupt(?:[ \t]*·[ \t]*←[ \t]*for[ \t]*agents)?|⏸[ \t]*plan[ \t]*mode[ \t]*on[ \t]*\([^)\n]{1,40}\)[ \t]*·[ \t]*esc[ \t]*to[ \t]*interrupt(?:[ \t]*·[ \t]*←[ \t]*for[ \t]*agents)?|[◐◑●○][ \t]*(?:low|medium|high)[ \t]*·[ \t]*\/effort|⎿[ \t]*Tip:[^\n●⏺]{0,160})$/i.test(l)) return true;
  if (/^[●⏺✻✶✳✢✽*·\s]*(?:Reading|Running|Searching|Updating|Editing|Writing|Listing|Fetching)[ \t]*\d+[ \t]*(?:file|shell[ \t]*command|search|tool)s?…$/i.test(l)) return true;
  if (/^(?=.*[✻✶✳✢✽])[✻✶✳✢✽*·…\d\s)]{1,16}$/u.test(l)) return true;
  if (/^[✻✶✳✢✽][a-zA-Z0-9…]{1,6}$/u.test(l)) return true;
  if (beforeFinalResponse && /^(?:\*[\d…]{1,6}|[●·*)]|[✻✶✳✢✽*]\d+[hms]?|\d{1,3})$/u.test(l)) return true;
  if (/^[❯─\s]+$/.test(l)) return true;
  return false;
}

/**
 * Normalize raw PTY visible text for the LLM judge. Always normalizes bare CR
 * redraws and residual ANSI/control escapes. When Claude Code has provably
 * finished its turn (`idleTurnEnd` matches), isolates the latest completed turn
 * and strips pre-completion spinner scrollback so 2KB of historical spinners
 * cannot drown out the final response; while a turn is still live, spinners are
 * kept intact so active work still classifies as `working`.
 */
export function prepareJudgeSnapshot(visible: string): PreparedJudgeSnapshot {
  const normalized = stripAnsi(visible)
    .replace(/\x1b?\[\?[\d;]*[a-zA-Z]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+$/gm, '');
  const idle = idleTurnEnd(normalized);
  if (!idle) {
    return { snapshot: normalized.slice(-4096), completedTurn: null, apiError: null };
  }
  const turns = [...normalized.matchAll(new RegExp(TURN_DONE_RE.source, TURN_DONE_RE.flags))];
  const done = turns.at(-1);
  if (!done || done.index === undefined) {
    return { snapshot: normalized.slice(-4096), completedTurn: idle.done, apiError: idle.apiError ?? null };
  }
  const previous = turns.at(-2);
  const turnStart = previous && previous.index !== undefined ? previous.index + previous[0].length : 0;
  const beforeDone = normalized.slice(turnStart, done.index);
  const doneAndAfter = normalized.slice(done.index).trim();
  const strippedLines = beforeDone.split('\n').map(stripLeadingInkChrome);
  let lastResponseStart = -1;
  for (let i = strippedLines.length - 1; i >= 0; i--) {
    const trimmed = strippedLines[i]!.trim();
    if (!trimmed || isPreCompletionNoiseLine(trimmed)) continue;
    if (/^[●⏺][^\s]/.test(trimmed) || /^[●⏺][ \t]+\S/.test(trimmed)) {
      lastResponseStart = i;
      break;
    }
  }
  const keptLines = strippedLines.filter((line, idx) => !isPreCompletionNoiseLine(line, lastResponseStart >= 0 && idx < lastResponseStart));
  const cleanedBefore = keptLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const combined = cleanedBefore ? `${cleanedBefore}\n${doneAndAfter}` : doneAndAfter;
  return {
    snapshot: combined.slice(-4096),
    completedTurn: idle.done,
    apiError: idle.apiError ?? null,
  };
}

/** Build the deterministic judge prompt and cache hash for a PTY snapshot. */
export function buildJudgePrompt(visible: string): {
  prompt: string;
  hash: string;
  prepared: PreparedJudgeSnapshot;
} {
  const prepared = prepareJudgeSnapshot(visible);
  const turnNote = prepared.completedTurn
    ? prepared.apiError
      ? '\nTurn status: this snapshot ends with a public API Error panel followed by Claude Code\'s completed-turn footer at an empty input prompt (❯), so the turn failed/stopped ("hung"), NOT "working" or "waiting".\n'
      : '\nTurn status: this snapshot ends with Claude Code\'s completed-turn footer followed by an empty input prompt (❯), so the turn HAS ALREADY FINISHED and is NOT "working". Classify "waiting" if the final response asks the user a concrete question or presents options/choices to pick from; otherwise classify "hung" (for example, a bare one-line status note with no question or option list).\n'
    : '';
  const prompt = `You are reading a snapshot of a terminal where Claude Code is running in plan mode for an automated test. Your job: classify the agent's current state.

Pick exactly ONE:
- WAITING — agent surfaced a question or option list and is sitting at the input prompt waiting for user reply. Signs: the agent's final response asks the user a concrete question (typically containing "?") or presents options/choices (numbered 1./2./3., lettered A)/B)/C) or -A)/-B), bulleted options like - Startup: / - Pivot:, or a direct prose question inviting a choice/reply), sitting at an empty input prompt (❯) with no active generation.
- WORKING — agent is actively generating or running tools right now. Signs: live in-progress spinners ending in "…" (e.g. "Musing…", "Marinating…", "thinking"), "esc to interrupt" at the bottom footer, in-flight tool calls ("Reading 1 file…", "Running 1 shell command…") with NO completed turn after them. Do NOT treat Claude Code's completed-turn summary ("✻ <Verb>ed for <time> · done <time>") as active work.
- HUNG — agent finished or stopped at an empty prompt without asking the user a question or presenting options (for example, an API Error, a crash, or a bare status line like "Scope pending: ..." with no question or option list).

COMPLETED-TURN RULE (highest precedence): if the snapshot ends with Claude Code's turn-completion line ("✻ <Verb>ed for <time> · done <HH:MM AM/PM>", e.g. "✻ Cooked for 17s · done 9:51 AM" or "✻ Crunched for 20s · done 9:56 AM") followed only by an empty input prompt ("❯") and optional idle footer ("← for agents", "? for shortcuts", or "⏸ plan mode on ... · ← for agents" without "esc to interrupt"), the turn HAS FINISHED and the state is NEVER "working". Ignore any earlier scrollback spinners, "thinking" lines, or tool-call lines ("Read 1 file", "Ran 1 shell command") above the final response. Classify "waiting" if the final response before that completion line asks the user a concrete question or presents choices/options (lettered, numbered, bulleted, or prose); otherwise classify "hung" (including when the turn ended on an API Error or a bare status line without asking a question).

RESIDUAL-SPINNER OVERRIDE: if a lettered/numbered option list (A)/B)/1./2.) AND a "Recommendation:" or "Reply with"/"Reply A" instruction are BOTH visible in this snapshot, classify "waiting" even when spinner glyphs (✻ ✶ ✳ ✢ ✽) are still animating — Claude Code keeps the spinner up at an idle prose decision, so a spinner alongside a fully-rendered question + reply-instruction is a residual render artifact, not active generation.
${turnNote}
Respond with strict JSON ONLY (no markdown fences, no prose; use single quotes inside reasoning if quoting text):
{"state":"waiting","reasoning":"one short sentence"}

Terminal snapshot (last 4KB):
\`\`\`
${prepared.snapshot}
\`\`\``;
  const hash = createHash('sha1').update(prompt).digest('hex').slice(0, 16);
  return { prompt, hash, prepared };
}

export async function judgePtyState(
  visible: string,
  ctx?: { testName?: string },
): Promise<PtyStateVerdict> {
  const { prompt, hash } = buildJudgePrompt(visible);

  const cached = PTY_VERDICT_CACHE.get(hash);
  if (cached) return cached;

  const judgeStart = Date.now();

  let verdict: PtyStateVerdict = {
    state: 'unknown',
    reasoning: 'judge call did not complete',
    hash,
    elapsedMs: 0,
  };

  try {
    // Use the same binary resolution as every PTY launch in this file —
    // judgePtyState previously hardcoded bare 'claude' three definitions
    // below resolveClaudeBinary(), breaking under hermetic PATHs.
    const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        resolveClaudeBinary() ?? 'claude',
        ['-p', '--model', resolveEvalModel('warmup'), '--max-turns', '1'],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => child.kill('SIGTERM'), 30_000);
      child.stdout.setEncoding('utf-8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf-8').on('data', chunk => { stderr += chunk; });
      child.stdin.on('error', () => {});
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
      child.stdin.end(prompt);
    });
    const elapsedMs = Date.now() - judgeStart;
    if (result.status === 0 && result.stdout) {
      // Pull the first {...} JSON object out of stdout. Haiku occasionally
      // wraps in ```json ...``` despite the prompt; tolerate that.
      const match = result.stdout.match(/\{[\s\S]*?"state"[\s\S]*?\}/);
      if (match) {
        try {
          const parsed = JSON.parse(match[0]);
          const state = ['waiting', 'working', 'hung'].includes(parsed.state)
            ? (parsed.state as 'waiting' | 'working' | 'hung')
            : 'unknown';
          verdict = {
            state,
            reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning.slice(0, 200) : '',
            hash,
            elapsedMs,
          };
        } catch {
          verdict = { state: 'unknown', reasoning: 'malformed JSON', hash, elapsedMs };
        }
      } else {
        verdict = { state: 'unknown', reasoning: 'no JSON in response', hash, elapsedMs };
      }
    } else {
      verdict = {
        state: 'unknown',
        reasoning: `claude exited ${result.status} (${(result.stderr ?? '').slice(0, 80)})`,
        hash,
        elapsedMs,
      };
    }
  } catch (err) {
    verdict = {
      state: 'unknown',
      reasoning: `judge spawn failed: ${(err as Error).message}`.slice(0, 200),
      hash,
      elapsedMs: Date.now() - judgeStart,
    };
  }

  if (verdict.state !== 'unknown') PTY_VERDICT_CACHE.set(hash, verdict);
  logPtyJudge({
    ts: new Date().toISOString(),
    testName: ctx?.testName ?? 'unknown',
    state: verdict.state,
    reasoning: verdict.reasoning,
    hash: verdict.hash,
    judgeMs: verdict.elapsedMs,
  });
  return verdict;
}
