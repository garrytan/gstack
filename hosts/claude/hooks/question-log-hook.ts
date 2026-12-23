#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * PostToolUse hook for AskUserQuestion (Claude Code, plan-tune cathedral T5).
 *
 * Reads hook stdin JSON, extracts every AUQ question + user choice from the
 * tool_input/tool_response, and writes them via gstack-question-log so the
 * substrate captures fires deterministically — no agent compliance required.
 *
 * Triggered by ~/.claude/settings.json:
 *   {
 *     "hooks": {
 *       "PostToolUse": [
 *         {
 *           "matcher": "(AskUserQuestion|mcp__.*__AskUserQuestion)",
 *           "hooks": [
 *             { "type": "command",
 *               "command": "$CLAUDE_PROJECT_DIR/.claude/skills/gstack/hosts/claude/hooks/question-log-hook",
 *               "timeout": 5 }
 *           ]
 *         }
 *       ]
 *     }
 *   }
 *
 * Invariants:
 *   - Always exits 0. A failing hook MUST NOT block the user's session.
 *     Errors land in ~/.gstack/hook-errors.log for postmortem.
 *   - Spawns gstack-question-log as a subprocess; that bin handles
 *     validation, dedup (source+tool_use_id), async derive.
 *   - Marker-first question_id (`<gstack-qid:foo-bar>`), hash fallback
 *     (D18 progressive markers).
 *
 * See docs/spikes/claude-code-hook-mutation.md for the protocol contract.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { HOOK_TIMEOUT_MS, hookChildBudgetMs, runBin } from './spawn-bin';
import { logHookError as sharedLogHookError } from './hook-log';
import { parseQidMarker } from '../../../scripts/qid-marker';
import { resolveWindowsBashCached } from '../../../lib/script-invocation';
import { resolveStateRoot } from '../../../lib/state-root';

interface HookStdin {
  session_id?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_use_id?: string;
  tool_input?: {
    questions?: Array<{
      question?: string;
      options?: Array<string | { label?: string; description?: string }>;
      multiSelect?: boolean;
    }>;
  };
  tool_response?: unknown;
  cwd?: string;
}

interface ExtractedQuestion {
  question_id: string;
  question_summary: string;
  options_count: number;
  user_choice: string;
  recommended?: string;
  free_text?: string;
  category?: string;
  door_type?: string;
}

const RECOMMENDED_LABEL_RE = /\(recommended\)\s*$/i;
const HOOK_STARTED_AT = Date.now() - Math.round(process.uptime() * 1000);
/** Below this much budget a child cannot launch and finish, so the hook skips it instead of starting a call it must kill. */
const MIN_LAUNCH_BUDGET_MS = 250;

/** Why the next gstack-question-log call is skipped with `budgetMs` left, or null when it may launch. */
export function launchSkipReason(budgetMs: number): string | null {
  if (budgetMs >= MIN_LAUNCH_BUDGET_MS) return null;
  return `the hook's ${HOOK_TIMEOUT_MS} ms budget is spent (${Math.max(0, budgetMs)} ms left, under the ${MIN_LAUNCH_BUDGET_MS} ms a call needs)`;
}

function logHookError(msg: string): void {
  sharedLogHookError('question-log-hook', msg);
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => (buf += chunk));
    process.stdin.on('end', () => resolve(buf));
    process.stdin.on('error', () => resolve(buf));
    // Hard cutoff so we don't hang the user's session waiting for stdin.
    setTimeout(() => resolve(buf), 2000);
  });
}

function hashQuestionId(skill: string, question: string, options: string[]): string {
  const sorted = [...options].sort().join('|');
  const h = crypto
    .createHash('sha1')
    .update(`${skill}::${question}::${sorted}`)
    .digest('hex');
  return `hook-${h.slice(0, 10)}`;
}

/**
 * Marker-first id extraction. Returns the marker id (stripped of the
 * <gstack-qid:...> wrapper) when present, else a hash-based hook- id.
 * Per D18 progressive markers — hash ids are observed-only, never used
 * as preference keys.
 */
function extractQuestionId(
  skill: string,
  questionText: string,
  options: string[],
): { id: string; signal_key?: string; marker_present: boolean; stripped_question: string } {
  const marker = parseQidMarker(questionText);
  if (marker) {
    return {
      id: marker.id,
      ...(marker.signal_key ? { signal_key: marker.signal_key } : {}),
      marker_present: true,
      stripped_question: marker.stripped,
    };
  }
  return {
    id: hashQuestionId(skill, questionText, options),
    marker_present: false,
    stripped_question: questionText,
  };
}

function optionLabels(opts: Array<string | { label?: string; description?: string }>): string[] {
  return opts.map((o) => (typeof o === 'string' ? o : o.label || o.description || ''));
}

/**
 * Parse "(recommended)" label-first per D2; fall back to "Recommendation: X"
 * prose match; refuse (return undefined) if ambiguous.
 */
function extractRecommended(questionText: string, opts: string[]): string | undefined {
  const labelMatches = opts.filter((o) => RECOMMENDED_LABEL_RE.test(o));
  if (labelMatches.length === 1) return labelMatches[0].replace(RECOMMENDED_LABEL_RE, '').trim();
  if (labelMatches.length > 1) return undefined; // ambiguous

  const m = questionText.match(/Recommendation:\s*([^\n]+)/i);
  if (!m) return undefined;
  const recPhrase = m[1].trim();
  const matchByPrefix = opts.find((o) => o.toLowerCase().startsWith(recPhrase.toLowerCase().slice(0, 12)));
  return matchByPrefix;
}

/**
 * Best-effort extraction of which option the user picked per question.
 * AUQ tool_response shape varies by Claude Code variant (native vs MCP),
 * and the hook stdin docs don't pin a single canonical shape. We handle
 * the common cases gracefully.
 *
 * Shape D is the current native AskUserQuestion result:
 *   { answers: { "<question text>": "<answer>" },
 *     annotations?: { "<question text>": { notes?, preview? } } }
 * The map is keyed by the question text exactly as passed in tool_input,
 * so extraction needs the questions themselves, not just a count.
 */
function extractUserChoices(
  response: unknown,
  questions: Array<{ question?: string; options?: Array<string | { label?: string; description?: string }> }>,
  diag?: (msg: string) => void,
): Array<{ choice: string; free_text?: string }> {
  const questionCount = questions.length;
  const out: Array<{ choice: string; free_text?: string }> = [];
  if (!response) {
    diag?.(`answer-extract: empty tool_response (typeof=${typeof response})`);
    for (let i = 0; i < questionCount; i++) out.push({ choice: '__unknown__' });
    return out;
  }
  const rec = response as Record<string, unknown>;
  // Shape D: { answers: {questionText: answer}, annotations?: {questionText: {notes}} }
  if (rec.answers && typeof rec.answers === 'object' && !Array.isArray(rec.answers)) {
    const answers = rec.answers as Record<string, unknown>;
    const annotations =
      rec.annotations && typeof rec.annotations === 'object' && !Array.isArray(rec.annotations)
        ? (rec.annotations as Record<string, Record<string, unknown>>)
        : {};
    const keys = Object.keys(answers);
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
    for (const q of questions) {
      const qText = q.question || '';
      let key: string | undefined = Object.prototype.hasOwnProperty.call(answers, qText)
        ? qText
        : keys.find((k) => norm(k) === norm(qText));
      // Single question, single answer: pair them even if the key drifted.
      if (key === undefined && keys.length === 1 && questionCount === 1) key = keys[0];
      if (key === undefined) {
        diag?.(`answer-extract: no answers key matched question "${qText.slice(0, 60)}"`);
        out.push({ choice: '__unknown__' });
        continue;
      }
      const v = answers[key];
      const rawChoice = Array.isArray(v) ? v.map(String).join(', ') : String(v ?? '__unknown__');
      // The bin compares user_choice === recommended, and recommended is
      // stored with the "(recommended)" suffix stripped — strip it here too.
      const choice = rawChoice.replace(RECOMMENDED_LABEL_RE, '').trim() || '__unknown__';
      const labels = optionLabels(q.options || []).map((l) =>
        l.replace(RECOMMENDED_LABEL_RE, '').trim().toLowerCase(),
      );
      const notes = annotations[key]?.notes;
      const isFreeText = !Array.isArray(v) && labels.length > 0 && !labels.includes(choice.toLowerCase());
      const freeText = notes !== undefined ? String(notes) : isFreeText ? rawChoice : undefined;
      out.push(freeText !== undefined ? { choice, free_text: freeText } : { choice });
    }
    return out;
  }
  // Shape A: { answers: [{option_label, free_text?}] }
  if (Array.isArray(rec.answers)) {
    for (const a of rec.answers as Array<Record<string, unknown>>) {
      const choice = (a.option_label || a.label || a.choice || a.answer || '__unknown__') as string;
      const freeText = (a.free_text || a.other_text) as string | undefined;
      out.push(freeText ? { choice, free_text: freeText } : { choice });
    }
    while (out.length < questionCount) out.push({ choice: '__unknown__' });
    return out;
  }
  // Shape B: { questions: [{user_answer}] }
  if (Array.isArray(rec.questions)) {
    for (const q of rec.questions as Array<Record<string, unknown>>) {
      const choice = (q.user_answer || q.answer || q.choice || '__unknown__') as string;
      out.push({ choice });
    }
    while (out.length < questionCount) out.push({ choice: '__unknown__' });
    return out;
  }
  // Unrecognized shape: log it for postmortem (never embed it in the record —
  // that poisons user_choice for every downstream metric).
  diag?.(`answer-extract: unrecognized tool_response shape: ${JSON.stringify(response).slice(0, 300)}`);
  for (let i = 0; i < questionCount; i++) {
    out.push({ choice: '__unknown__' });
  }
  return out;
}

function detectSkill(cwd: string | undefined): string {
  // Best-effort: cwd often contains the project slug but rarely the running
  // skill. Without a session-state mechanism, leave as 'unknown' — the
  // skill marker (<gstack-skill:NAME>) embedded in question text per
  // future plan-tune work is the durable path.
  void cwd;
  return 'unknown';
}

function spawnLog(payload: Record<string, unknown>, budgetMs: number, cwd?: string): void {
  const startedAt = Date.now();
  const res = runBin('gstack-question-log', [JSON.stringify(payload)], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: budgetMs,
    // Run from the originating tool call's cwd so gstack-slug resolves to
    // the project the user is actually in, not the hook script's location.
    cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
  });
  if (res.status !== 0) {
    const how = res.signal ? ` (${res.signal} after ${Date.now() - startedAt} of ${budgetMs} ms)` : '';
    logHookError(`gstack-question-log exited ${res.status}${how}: ${res.stderr || res.stdout}`);
  }
}

async function main(): Promise<void> {
  const raw = await readStdin();
  if (!raw.trim()) {
    process.exit(0);
  }
  let stdin: HookStdin;
  try {
    stdin = JSON.parse(raw);
  } catch (e) {
    logHookError(`stdin parse failed: ${(e as Error).message}`);
    process.exit(0);
  }

  const toolName = stdin.tool_name || '';
  if (
    toolName !== 'AskUserQuestion' &&
    !toolName.match(/^mcp__.+__AskUserQuestion$/)
  ) {
    // Matcher should have filtered this out; defensive no-op.
    process.exit(0);
  }

  const questions = stdin.tool_input?.questions || [];
  if (questions.length === 0) {
    process.exit(0);
  }

  const skill = detectSkill(stdin.cwd);
  const choices = extractUserChoices(stdin.tool_response, questions, (msg) =>
    logHookError(`${msg} (tool_use_id=${stdin.tool_use_id || 'n/a'})`),
  );
  if (process.platform === 'win32') resolveWindowsBashCached(path.join(resolveStateRoot(), 'cache', 'windows-bash.json'));

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const qText = q.question || '';
    if (!qText) continue;

    const opts = optionLabels(q.options || []);
    const { id, signal_key, stripped_question } = extractQuestionId(skill, qText, opts);
    const recommended = extractRecommended(stripped_question, opts);
    const summary = stripped_question.slice(0, 200);
    const choice = choices[i] || { choice: '__unknown__' };

    const payload: Record<string, unknown> = {
      skill,
      question_id: id,
      question_summary: summary,
      options_count: opts.length,
      user_choice: String(choice.choice).slice(0, 64),
      source: choice.free_text ? 'auq-other' : 'hook',
      session_id: stdin.session_id?.slice(0, 64),
      tool_use_id: stdin.tool_use_id?.slice(0, 128),
    };
    if (recommended) payload.recommended = recommended.slice(0, 64);
    if (signal_key) payload.signal_key = signal_key;
    if (choice.free_text) payload.free_text = String(choice.free_text);

    const budgetMs = hookChildBudgetMs(HOOK_STARTED_AT);
    const skip = launchSkipReason(budgetMs);
    if (skip) {
      logHookError(`gstack-question-log skipped for questions ${i + 1}-${questions.length}: ${skip}`);
      break;
    }
    spawnLog(payload, budgetMs, stdin.cwd);
  }

  process.exit(0);
}

if (import.meta.main) {
  try {
    await main();
  } catch (e) {
    logHookError(`main crash: ${(e as Error).message}`);
    process.exit(0);
  }
}
