/**
 * skill-contract — the skill contract checker (GST-1088, lane A).
 *
 * A targeted skill declares the outputs that must exist before it is done, in
 * its SKILL.md frontmatter (schema frozen in plan-v2):
 *
 *   contract: { version: 1, items: [ { id, kind, ... } ] }
 *
 * checkContract() is a pure function of a Claude Code transcript or a Codex
 * rollout (the JSONL a hook payload's transcript_path names; parseTranscript
 * tells them apart by content, lib/codex-rollout.ts reads the rollout): the
 * model never self-records. Waivers
 * are read the same way, from the `gstack-skill-contract waive` Bash calls in
 * that transcript, and count as misses for follow. The Stop hook
 * (hosts/claude/hooks/skill-contract-stop-hook.ts) and `gstack-skill-contract`
 * (check, report, waive) are its two callers; evals can reuse `check`.
 * Records live under $GSTACK_STATE_ROOT/skill-contracts/<session id>.json,
 * written atomically. Docs: docs/skill-routing-and-contracts.md.
 */
import * as fs from 'fs';
import * as path from 'path';
import { isCodexRollout, parseCodexRollout } from './codex-rollout';
import { atomicWriteSync } from './fs-atomic';
import { envOutsideVoiceDisabled, readStoredCodexReviews } from './outside-consent';
import { detectHighRiskTriggers, isTestPath, SINGLE_PASS_LINE_LIMIT, SINGLE_PASS_TOTAL_LINE_LIMIT } from './review-precision';
import { installedSkillsDir, readFrontmatter, scanInstalledSkills } from './skill-route';
import { resolveStateRoot } from './state-root';

export const TRANSCRIPT_MAX_BYTES = 32 * 1024 * 1024;
export const ITEM_KINDS = ['report_labels', 'selected_specialists_dispatched', 'agent_dispatch', 'outside_voice'] as const;
export type ItemKind = typeof ITEM_KINDS[number];
/** Kinds a contract may still list from an older gstack: each such item is skipped with a warning, not checked. */
const REMOVED_KINDS = ['check_after_last_edit'];
const ITEM_ID = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const MAX_ITEMS = 20;

/** Stable exit codes of gstack-skill-contract; each has an anchor in docs/skill-routing-and-contracts.md. */
export const EXIT = { MET: 0, UNMET: 1, USAGE: 2, STATE_ERROR: 3, UNKNOWN_SHAPE: 4, NO_CONTRACT: 5, NOT_LOADED: 6 } as const;
export const STATE_ERROR_DOC = 'docs/skill-routing-and-contracts.md#state-error';

export interface ContractItem {
  id: string;
  kind: ItemKind;
  heading?: string;
  labels?: string[];
  match?: string;
  /** agent_dispatch on Codex: the task name that stands in for match when Codex encrypted the spawn message. */
  task_name?: string;
  marker?: string;
  empty_marker?: string;
  /** outside_voice: the review pass whose status line gstack-outside-voice must print (pass=<pass>). */
  pass?: string;
  /** selected_specialists_dispatched: when a Bash result prints marker with N over over, names are required too, listed on the line or not. */
  large_diff?: { marker: string; over: number; names: string[] };
  /** agent_dispatch: on low-risk diffs where Bash prints marker with N under under (and optional total_marker under total_under) and no override was requested, an inline pass satisfies the item without spawning a subagent. */
  inline_under?: { marker: string; under: number; total_marker?: string; total_under?: number };
  /** report_labels: when true, emitting any CRITICAL finding requires a non-error gstack-review-precision gate Bash run. */
  precision_gate?: boolean;
  fix?: string;
  summary?: string;
}
/** skipped: one warning per item whose kind was removed from gstack; the item is not checked. */
export interface Contract { version: 1; items: ContractItem[]; skipped?: string[] }

export class StateError extends Error {
  constructor(readonly file: string, readonly why: string) { super(`${file}: ${why}`); }
}
export class UnknownShape extends Error {}

export function skippedLine(file: string, why: string): string {
  return `gstack-skill-contract: SKILL_CONTRACT_SKIPPED ${file}: ${why}`;
}

export function stateErrorLine(file: string, why: string): string {
  return `gstack-skill-contract: SKILL_CONTRACT_STATE_ERROR ${file}: ${why}; stop allowed, miss not recorded (see ${STATE_ERROR_DOC})`;
}

const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const errText = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? (e instanceof Error ? e.message : String(e));
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The `contract:` key and its indented lines, or null when the frontmatter has none. */
export function contractBlock(frontmatter: string): string | null {
  const lines = frontmatter.split('\n');
  const start = lines.findIndex(l => /^contract:/.test(l));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && (!lines[end].trim() || /^\s/.test(lines[end]))) end++;
  return lines.slice(start, end).join('\n');
}

export function parseContract(frontmatter: string): { contract: Contract } | { error: string } | null {
  const block = contractBlock(frontmatter);
  if (block === null) return null;
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(block);
  } catch (e) {
    return { error: `contract block is not valid YAML (${errText(e)})` };
  }
  return validateContract(isObject(doc) ? doc.contract : undefined);
}

const STRING_FIELDS = ['heading', 'match', 'task_name', 'marker', 'empty_marker', 'pass', 'fix', 'summary'] as const;
const TASK_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const REGEX_FIELDS = ['match'] as const;

/**
 * Every default matcher string the checker uses, in one table: edit it here. A contract item's own marker or
 * empty_marker replaces its row for that item. Markers are literal text in which a whole-word N is a number.
 */
export const DEFAULT_MATCHERS = {
  /** selected_specialists_dispatched: the selection line. The names are the rest of the line; N = 0 selects none. */
  specialistSelection: 'Dispatching N specialists:',
  /** selected_specialists_dispatched: a line that means no specialist was selected. */
  specialistsSkipped: 'specialists skipped',
  /** Any contract: a line of the turn's final message, starting with this, means the skill ended the run early (met). A final STATUS: BLOCKED does too. */
  earlyExit: 'Nothing to review',
  /** outside_voice: the helper whose own result line counts, and the line it prints (OUTSIDE_STATUS: <status> ... pass=<pass>). */
  outsideVoiceCommand: 'gstack-outside-voice',
  outsideVoiceStatus: 'OUTSIDE_STATUS:',
  /** outside_voice: the Codex preflight, whose non-ready mode line (not ready, not unverified) is the recorded skip. */
  codexProbeCommand: 'gstack-codex-probe',
  codexModeSkip: 'CODEX_MODE:',
} as const;

const PRECISION_GATE_COMMAND = 'gstack-review-precision';

/**
 * A marker as a pattern: literal text, case-insensitive, any run of spaces matching any whitespace, and a whole-word
 * N matching a number (the first one captured as count). The names are the rest of that line.
 */
export function markerPattern(marker: string): RegExp {
  const literal = (s: string) => s.split(/\s+/).map(escapeRe).join('\\s+');
  const body = marker.split(/\bN\b/).map(literal).map((s, i) => (i === 0 ? s : `${i === 1 ? '(?<count>\\d+)' : '\\d+'}${s}`)).join('');
  return new RegExp(`${body}\\s*(?<names>[^\\n]*)`, 'i');
}

export function validateContract(raw: unknown): { contract: Contract } | { error: string } {
  if (!isObject(raw)) return { error: 'contract must be a mapping' };
  if (raw.version !== 1) return { error: `contract version ${JSON.stringify(raw.version)} is not supported (expected 1)` };
  if (!Array.isArray(raw.items) || !raw.items.length || raw.items.length > MAX_ITEMS) {
    return { error: `contract items must be a list of 1 to ${MAX_ITEMS} items` };
  }
  const items: ContractItem[] = [];
  const skipped: string[] = [];
  for (const [n, item] of raw.items.entries()) {
    if (!isObject(item)) return { error: `items[${n}] must be a mapping` };
    const id = item.id;
    if (typeof id !== 'string' || !ITEM_ID.test(id)) return { error: `items[${n}].id must match ${ITEM_ID}` };
    if (items.some(i => i.id === id)) return { error: `duplicate item id ${id}` };
    if (REMOVED_KINDS.includes(item.kind)) {
      skipped.push(`${id}: kind ${item.kind} was removed from gstack, so this item is not checked; delete it from the contract`);
      continue;
    }
    if (!(ITEM_KINDS as readonly string[]).includes(item.kind)) {
      return { error: `${id}: unknown kind ${JSON.stringify(item.kind)} (expected one of ${ITEM_KINDS.join(', ')})` };
    }
    const out: ContractItem = { id, kind: item.kind };
    for (const field of STRING_FIELDS) {
      if (item[field] === undefined) continue;
      if (typeof item[field] !== 'string' || !item[field].trim()) return { error: `${id}: ${field} must be a non-empty string` };
      out[field] = item[field].trim();
    }
    for (const field of REGEX_FIELDS) {
      if (out[field] === undefined) continue;
      try { new RegExp(out[field] as string, 'i'); } catch { return { error: `${id}: ${field} is not a valid regular expression` }; }
    }
    if (out.kind === 'report_labels') {
      if (!out.heading) return { error: `${id}: report_labels needs a heading` };
      if (!Array.isArray(item.labels) || !item.labels.length || item.labels.some((l: unknown) => typeof l !== 'string' || !l.trim())) {
        return { error: `${id}: report_labels needs labels, a list of non-empty strings` };
      }
      out.labels = item.labels.map((l: string) => l.trim());
    }
    if (item.precision_gate !== undefined) {
      if (out.kind !== 'report_labels' || typeof item.precision_gate !== 'boolean') {
        return { error: `${id}: precision_gate applies only to report_labels and must be a boolean` };
      }
      out.precision_gate = item.precision_gate;
    }
    if (out.kind === 'agent_dispatch' && !out.match) return { error: `${id}: agent_dispatch needs match` };
    if (out.task_name !== undefined && out.kind !== 'agent_dispatch') return { error: `${id}: task_name applies only to agent_dispatch` };
    if (out.task_name !== undefined && !TASK_NAME.test(out.task_name)) return { error: `${id}: task_name must match ${TASK_NAME}` };
    if (out.kind === 'agent_dispatch' && out.marker) return { error: `${id}: agent_dispatch takes no marker until the checker can bind a marker to the dispatch it names (GST-1242)` };
    if ((out.kind === 'outside_voice') !== (out.pass !== undefined) || (out.pass !== undefined && !/^[a-z][a-z0-9-]{0,31}$/.test(out.pass))) {
      return { error: `${id}: outside_voice needs pass, a lowercase pass name, and only outside_voice takes pass` };
    }
    if (item.large_diff !== undefined) {
      const ld = item.large_diff;
      const names = isObject(ld) && Array.isArray(ld.names) ? ld.names : [];
      if (out.kind !== 'selected_specialists_dispatched' || !isObject(ld) || typeof ld.marker !== 'string' || !/\bN\b/.test(ld.marker) ||
        !Number.isInteger(ld.over) || ld.over < 0 || !names.length || names.some((n: unknown) => typeof n !== 'string' || !SAFE_SPECIALIST.test(n.trim()))) {
        return { error: `${id}: large_diff applies only to selected_specialists_dispatched, as { marker: "<text with N>", over: <integer>, names: [<specialist>, ...] }` };
      }
      out.large_diff = { marker: ld.marker.trim(), over: ld.over, names: names.map((n: string) => n.trim()) };
    }
    if (item.inline_under !== undefined) {
      const iu = item.inline_under;
      if (out.kind !== 'agent_dispatch' || !isObject(iu) || typeof iu.marker !== 'string' || !/\bN\b/.test(iu.marker) ||
        !Number.isInteger(iu.under) || iu.under <= 0) {
        return { error: `${id}: inline_under applies only to agent_dispatch, as { marker: "<text with N>", under: <positive integer> }` };
      }
      const hasTotalMarker = iu.total_marker !== undefined;
      const hasTotalUnder = iu.total_under !== undefined;
      if (hasTotalMarker !== hasTotalUnder) {
        return { error: `${id}: inline_under total_marker and total_under must be provided together` };
      }
      if (hasTotalMarker && (typeof iu.total_marker !== 'string' || !/\bN\b/.test(iu.total_marker) ||
        !Number.isInteger(iu.total_under) || (iu.total_under as number) < iu.under)) {
        return { error: `${id}: inline_under total_marker must contain N and total_under must be an integer >= under` };
      }
      out.inline_under = hasTotalMarker
        ? { marker: iu.marker.trim(), under: iu.under, total_marker: (iu.total_marker as string).trim(), total_under: iu.total_under as number }
        : { marker: iu.marker.trim(), under: iu.under };
    }
    items.push(out);
  }
  if (!items.length) return { error: `every item uses a removed kind (${skipped.join('; ')})` };
  return { contract: skipped.length ? { version: 1, items, skipped } : { version: 1, items } };
}

/** One plain phrase per item, for the routing hint's "Done means" variant. */
export function itemSummary(item: ContractItem): string {
  if (item.summary) return item.summary;
  switch (item.kind) {
    case 'report_labels': return `a ${item.heading} with ${(item.labels ?? []).join(', ')}${item.precision_gate ? ' (plus gstack-review-precision gate when CRITICAL >= 1)' : ''}`;
    case 'selected_specialists_dispatched': return 'one Agent dispatch per selected specialist';
    case 'agent_dispatch': return `an Agent dispatch matching /${item.match}/${item.inline_under ? ` (or inline single-pass when low-risk and ${item.inline_under.marker} < ${item.inline_under.under}${item.inline_under.total_marker && item.inline_under.total_under !== undefined ? `, ${item.inline_under.total_marker} < ${item.inline_under.total_under}` : ''})` : ''}`;
    case 'outside_voice': return `gstack-outside-voice's own ${item.pass} status line, or the preflight's non-ready CODEX_MODE line`;
  }
}

export type TranscriptEvent =
  | { kind: 'prompt' | 'meta' | 'text'; line: number; text: string }
  | { kind: 'tool_use'; line: number; id: string; name: string; input: Record<string, any> }
  | { kind: 'tool_result'; line: number; id: string; text: string; isError: boolean }
  /** Codex only: the model read, or Codex injected, a gstack-* SKILL.md (lib/codex-rollout.ts). */
  | { kind: 'load'; line: number; skill: string; via: 'read' | 'injected' };
/** format and subagent are set only on a Codex rollout; a Claude Code transcript leaves both out. */
export interface Transcript { events: TranscriptEvent[]; sessionId: string | null; format?: 'codex'; subagent?: boolean }

const META_PREFIX = /^\s*<(?:local-command-stdout|local-command-stderr|system-reminder|task-notification|user-prompt-submit-hook|bash-input|bash-stdout|bash-stderr)\b/;

function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(b => isObject(b) && typeof b.text === 'string').map(b => b.text).join('\n');
}

/**
 * Main-thread events of a Claude Code transcript JSONL. Sidechain (subagent) records are skipped unless
 * includeSidechain is set (a subagent's own agent-<id>.jsonl holds only sidechain records); unparseable lines (a
 * partial last line) are skipped. A Codex rollout (first record session_meta) goes to parseCodexRollout instead.
 * Throws UnknownShape when the file is not a transcript this parser knows.
 */
export function parseTranscript(text: string, opts: { includeSidechain?: boolean } = {}): Transcript {
  if (isCodexRollout(text)) return parseCodexRollout(text);
  const events: TranscriptEvent[] = [];
  let sessionId: string | null = null;
  let lines = 0;
  let objects = 0;
  let messages = 0;
  for (const [idx, raw] of text.split('\n').entries()) {
    if (!raw.trim()) continue;
    lines++;
    let rec: unknown;
    try { rec = JSON.parse(raw); } catch { continue; }
    if (!isObject(rec)) continue;
    objects++;
    const att = rec.type === 'attachment' && isObject(rec.attachment) ? rec.attachment : null;
    if (att && att.type === 'queued_command' && att.commandMode === 'task-notification' && typeof att.prompt === 'string') {
      if (rec.isSidechain !== true || opts.includeSidechain) events.push({ kind: 'meta', line: idx + 1, text: att.prompt });
      continue;
    }
    if (rec.type !== 'user' && rec.type !== 'assistant') continue;
    const line = idx + 1;
    if (!isObject(rec.message)) throw new UnknownShape(`line ${line}: ${rec.type} record without a message object`);
    const content = rec.message.content;
    if (typeof content !== 'string' && !Array.isArray(content)) throw new UnknownShape(`line ${line}: message content is neither text nor a block list`);
    messages++;
    if (rec.isSidechain === true && !opts.includeSidechain) continue;
    if (typeof rec.sessionId === 'string') sessionId = rec.sessionId;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    for (const block of blocks) {
      if (!isObject(block)) continue;
      if (rec.type === 'assistant') {
        if (block.type === 'text' && typeof block.text === 'string') events.push({ kind: 'text', line, text: block.text });
        if (block.type === 'tool_use' && typeof block.name === 'string') {
          events.push({ kind: 'tool_use', line, id: String(block.id ?? ''), name: block.name, input: isObject(block.input) ? block.input : {} });
        }
      } else if (block.type === 'tool_result') {
        events.push({ kind: 'tool_result', line, id: String(block.tool_use_id ?? ''), text: blockText(block.content), isError: block.is_error === true });
      } else if (block.type === 'text' && typeof block.text === 'string') {
        events.push({ kind: rec.isMeta === true || META_PREFIX.test(block.text) ? 'meta' : 'prompt', line, text: block.text });
      }
    }
  }
  if (lines > 0 && objects === 0) throw new UnknownShape('no line is a JSON object');
  if (objects > 0 && messages === 0) throw new UnknownShape('no user or assistant message records');
  return { events, sessionId };
}

/**
 * The transcript with the Stop payload's last_assistant_message as its final text, when the file does not end on it
 * yet: Claude Code can fire Stop before it writes the turn's last message.
 */
export function withFinalMessage(t: Transcript, message: unknown): Transcript {
  if (typeof message !== 'string' || !message.trim()) return t;
  const lastPrompt = t.events.map(e => e.kind).lastIndexOf('prompt');
  const lastText = t.events.slice(lastPrompt + 1).filter(e => e.kind === 'text').pop() as { text: string } | undefined;
  if (lastText?.text.trim() === message.trim()) return t;
  const line = (t.events[t.events.length - 1]?.line ?? 0) + 1;
  return { ...t, events: [...t.events, { kind: 'text', line, text: message }] };
}

export function readTranscriptFile(file: string): string {
  try {
    const size = fs.statSync(file).size;
    if (size > TRANSCRIPT_MAX_BYTES) throw new StateError(file, `transcript is ${size} bytes, over the ${TRANSCRIPT_MAX_BYTES} byte read limit`);
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e instanceof StateError) throw e;
    throw new StateError(file, `cannot read transcript (${errText(e)})`);
  }
}

export const canonicalSkill = (name: string) => name.trim().toLowerCase().replace(/^\//, '').replace(/^gstack:/, '');
export function sameSkill(a: string, b: string): boolean {
  const x = canonicalSkill(a);
  const y = canonicalSkill(b);
  return x === y || x === `gstack-${y}` || `gstack-${x}` === y;
}

export interface SkillLoad { skill: string; at: number; line: number; via: 'skill-tool' | 'slash-command' | 'read' | 'injected' }

/**
 * Every skill load in order: a Skill tool call, a typed /command, or a Read of a SKILL.md under a skills/ directory (an
 * installed skill, not a checkout's source). On Codex, the load events lib/codex-rollout.ts found.
 */
export function skillLoads(t: Transcript): SkillLoad[] {
  const loads: SkillLoad[] = [];
  t.events.forEach((e, at) => {
    if (e.kind === 'load') {
      loads.push({ skill: canonicalSkill(e.skill), at, line: e.line, via: e.via });
    } else if (e.kind === 'tool_use' && e.name === 'Skill') {
      const name = e.input.skill ?? e.input.command;
      if (typeof name === 'string' && name.trim()) loads.push({ skill: canonicalSkill(name.split(/\s/)[0]), at, line: e.line, via: 'skill-tool' });
    } else if (e.kind === 'tool_use' && e.name === 'Read' && typeof e.input.file_path === 'string') {
      const m = /(?:^|[\\/])skills[\\/](?:.*[\\/])?([^\\/]+)[\\/]SKILL\.md$/.exec(e.input.file_path);
      if (m) loads.push({ skill: canonicalSkill(m[1]), at, line: e.line, via: 'read' });
    } else if (e.kind === 'prompt') {
      const m = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/.exec(e.text);
      if (m) loads.push({ skill: canonicalSkill(m[1]), at, line: e.line, via: 'slash-command' });
    }
  });
  return loads;
}

export const STATUS_RE = /^[ \t>*_-]*(?:\*\*|__)?(?:STATUS|Status)(?:\*\*|__)?[ \t]*(?:\*\*|__)?:[ \t]*(?:\*\*|__)?[ \t]*(DONE_WITH_CONCERNS|DONE|BLOCKED|NEEDS_CONTEXT)\b/m;
const AGENT_TOOLS = /^(?:Agent|Task)$/;
const SAFE_SPECIALIST = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;
const WAIVE_RE = /gstack-skill-contract["']?\s+waive\s+["']?([A-Za-z0-9][A-Za-z0-9_.-]*)["']?/;

type ToolUse = Extract<TranscriptEvent, { kind: 'tool_use' }>;
type ToolResult = Extract<TranscriptEvent, { kind: 'tool_result' }>;
const isToolUse = (e: TranscriptEvent): e is ToolUse => e.kind === 'tool_use';
const bashCommand = (e: TranscriptEvent) => (isToolUse(e) && e.name === 'Bash' ? String(e.input.command ?? '') : null);
const agentText = (e: ToolUse) => [e.input.description, e.input.prompt, e.input.subagent_type, e.input.name].filter(v => typeof v === 'string').join('\n');

export function labelValue(text: string, label: string): string | null {
  const re = new RegExp(`^[ \\t>*_|-]*(?:\\*\\*|__)?${escapeRe(label)}[ \\t]*(?:\\*\\*|__)?[ \\t]*:[ \\t]*(?:\\*\\*|__)?(.*)$`, 'im');
  const m = re.exec(text);
  return m ? m[1].replace(/(?:\*\*|__)\s*$/, '').replace(/^`+|`+$/g, '').trim() : null;
}

export function isPlaceholder(value: string): boolean {
  const v = value.trim();
  return !v || /^\[[^\]]*\]$/.test(v) || /^<[^>]*>$/.test(v) || /^[A-Z_]+(?:\s*\|\s*[A-Z_]+)+$/.test(v) ||
    /^(?:tbd|tba|todo|xxx|fixme|placeholder|\.{2,}|…|-+|—|\?+)$/i.test(v);
}

const KNOWN_SPECIALIST_NAME = /^(?:security|data[- _]?migration|api[- _]?contract|design|performance|state[- _]?machines?|testing|maintainability|simplification|cross[- _]?cutting|red[- _]?team)$/i;
const NAMED_SPECIALIST_IN_LINE = /\b(?:security|data[- _]?migration|api[- _]?contract|design|performance|state[- _]?machines?|testing|maintainability|simplification|cross[- _]?cutting|red[- _]?team)\b/i;
const SPECIALIST_CHECKLIST_RE = /(?:^|[\s"'`/(])review\/(?:specialists\/(security|data-migration|api-contract|performance|state-machines|testing|maintainability|simplification|cross-cutting|red-team)|design-checklist)\.md\b/i;
const SPECIALIST_ROLE_RE = /\b(security|data[- ]migration|api[- ]contract|design|performance|state[- ]machines?|testing|maintainability|simplification|cross[- ]cutting|red[- ]team)\s+specialist\b/i;
const SELECTION_BASH_CMD_RE = /\bgstack-review-(?:precision|plan)\b/i;
const EXPLICIT_ZERO_REST = /^(?:none|0|skipped|n\/a)(?:\*\*|__)?(?=$|\n|[ \t]*[.)—–(]|\s+-\s)/i;
const SPECIALIST_VARIANT_COUNTED = /(?:Dispatching|Selected|Launching|Running)\s+(?<count>\d+)\s+(?:(?:domain|focused|matched|applicable|parallel)\s+)?specialists?(?:\*\*|__)?\s*:\s*(?:\*\*|__)?(?<names>[^\n]*)/i;
const SPECIALIST_VARIANT_NAMED = [
  /(?:^|\n)[ \t>*_-]*(?:\*\*|__)?(?:Dispatching|Selected|Launching|Running)\s+(?:(?:domain|focused|matched|applicable)\s+)?specialists?(?:\*\*|__)?\s*:\s*(?<names>[^\n]*)/i,
  /(?:^|\n)[ \t>*_-]*(?:\*\*|__)?Specialists?\s+selected(?:\*\*|__)?\s*:\s*(?<names>[^\n]*)/i,
];
const PAREN_SKIP_RE = /\b(?:skip(?:ped|ping)?|not\s+dispatched|excluded|capped|gated|omitted|unless)\b/i;
const NAMED_SPECIALIST_GLOBAL = /\b(?:security|data[- _]?migration|api[- _]?contract|design|performance|state[- _]?machines?|testing|maintainability|simplification|cross[- _]?cutting|red[- _]?team)\b/gi;
const SUBSET_SKIP_PREFIX = /\b(?:other|remaining|unmatched|non-matching|additional|extra)$/i;
const NEGATED_SKIP_PREFIX = /\b(?:not|never|don't|do\s+not)$/i;
const LINE_SKIP_LEAD = '(?:^|\\n)[ \\t>*_-]*(?:\\*\\*|__)?(?:(?:Review(?:[ \\t]+Army)?|Specialists?|Dispatch|Step[ \\t]+4\\.5)[ \\t]*:[ \\t]*|(?:Small|Tiny|Pure|Docs?|Config|Diff|Test|Single)[^\\n.:;!?]{0,40}(?:[ \\t]*[—–:][ \\t]*|[ \\t]+-[ \\t]+))?(?:\\*\\*|__)?';
const SPECIALIST_SKIP_VARIANTS = [
  new RegExp(`${LINE_SKIP_LEAD}(?:skipping|skipped)\\s+(?:all\\s+|domain\\s+|review[- ]army\\s+)?specialists?\\b`, 'i'),
  new RegExp(`${LINE_SKIP_LEAD}specialists?\\s+(?:dispatch|fan[- ]out|review|selection)\\s+skipped\\b`, 'i'),
  new RegExp(`${LINE_SKIP_LEAD}(?:no|0|zero)\\s+(?:domain\\s+|matched\\s+|applicable\\s+|review[- ]army\\s+)?specialists?\\s+(?:selected|dispatched|triggered|matched|needed|applicable|required|run|launched)\\b`, 'i'),
  /(?:^|\n)[ \t>*_-]*(?:\*\*|__)?specialists?(?:\*\*|__)?\s*:\s*(?:none|0|skipped|n\/a)(?:\*\*|__)?(?=$|\n|[ \t]*[.)—–(]|\s+-\s)/i,
];

function parseNames(raw: string): string[] {
  const end = raw.search(/\.\s|\.$|;\s*(?:Skipped|Gated|Capped|Excluded|Filtered)\s*:|\s(?:Skipped|Gated|Capped|Excluded|Filtered)\s*:|"(?=\s*\}|\s*,\s*"[a-z_]+":)|\}/i);
  const preEnd = end < 0 ? raw : raw.slice(0, end);
  const parenNames: string[] = [];
  const slice = preEnd.replace(/\(([^)]*)\)/g, (_m, inner: string) => {
    if (!PAREN_SKIP_RE.test(inner)) {
      for (const hit of inner.matchAll(NAMED_SPECIALIST_GLOBAL)) {
        const name = hit[0].trim();
        if (name && !parenNames.some(p => p.toLowerCase() === name.toLowerCase())) parenNames.push(name);
      }
    }
    return ' ';
  });
  const out: string[] = [];
  for (const seg of slice.split(/,|;|\band\b/)) {
    const parts = seg.split(/\s+[-–—]\s+/);
    const head = parts[0].replace(/[\[\]()"'`*]/g, '').trim();
    if (head && !/^none$/i.test(head)) out.push(head);
    for (let i = 1; i < parts.length; i++) {
      const candidate = parts[i].replace(/[\[\]()"'`*]/g, '').trim();
      if (candidate && KNOWN_SPECIALIST_NAME.test(candidate)) out.push(candidate);
    }
  }
  for (const name of parenNames) {
    if (!out.some(existing => existing.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  return out;
}

function parseCountedSelection(countRaw: string | undefined, namesRaw: string): string[] | null {
  if (countRaw === '0') return [];
  const parsed = parseNames(namesRaw);
  if (!parsed.every(n => SAFE_SPECIALIST.test(n))) return null;
  const declared = countRaw !== undefined ? Number(countRaw) : NaN;
  if (Number.isInteger(declared) && declared > 0 && parsed.length < declared) return null;
  return parsed;
}

function findUnquotedMatch(src: string, re: RegExp): RegExpExecArray | null {
  const flags = re.flags.includes('g') ? re.flags : re.flags + 'g';
  const g = new RegExp(re.source, flags);
  for (const hit of src.matchAll(g)) {
    if (hit.index !== undefined && !isQuotedInstructionLine(src, hit.index)) return hit;
  }
  return null;
}

function extractCountedSelection(src: string, marker: RegExp, allowVariants: boolean): string[] | null {
  const m = findUnquotedMatch(src, marker);
  if (m) {
    const parsed = parseCountedSelection(m.groups?.count, m.groups?.names ?? '');
    if (parsed !== null) return parsed;
  }
  if (!allowVariants) return null;
  const counted = findUnquotedMatch(src, SPECIALIST_VARIANT_COUNTED);
  if (counted) {
    const parsed = parseCountedSelection(counted.groups?.count, counted.groups?.names ?? '');
    if (parsed !== null) return parsed;
  }
  return null;
}

function extractNamedSelection(src: string, allowVariants: boolean): string[] | null {
  if (!allowVariants) return null;
  for (const re of SPECIALIST_VARIANT_NAMED) {
    const named = findUnquotedMatch(src, re);
    if (!named) continue;
    const raw = (named.groups?.names ?? '').trim();
    if (EXPLICIT_ZERO_REST.test(raw)) return [];
    const parsed = parseNames(raw);
    if (parsed.length > 0 && parsed.every(n => SAFE_SPECIALIST.test(n) && KNOWN_SPECIALIST_NAME.test(n))) return parsed;
  }
  return null;
}

function hasUnparseableCountedSelection(src: string, marker: RegExp, allowVariants: boolean): boolean {
  const m = findUnquotedMatch(src, marker);
  if (m && parseCountedSelection(m.groups?.count, m.groups?.names ?? '') === null) return true;
  if (!allowVariants) return false;
  const counted = findUnquotedMatch(src, SPECIALIST_VARIANT_COUNTED);
  return Boolean(counted && parseCountedSelection(counted.groups?.count, counted.groups?.names ?? '') === null);
}

function isNamedOrListSkipRest(src: string, endIdx: number): boolean {
  const nl = src.indexOf('\n', endIdx);
  const rest = src.slice(endIdx, nl < 0 ? src.length : nl);
  return /^\s*:/.test(rest) || NAMED_SPECIALIST_IN_LINE.test(rest);
}

function isQuotedInstructionLine(src: string, idx: number): boolean {
  const lineStart = src.lastIndexOf('\n', idx) + 1;
  const lineEnd = src.indexOf('\n', idx);
  const line = src.slice(lineStart, lineEnd < 0 ? src.length : lineEnd);
  const before = src.slice(lineStart, idx);
  if (/\$DIFF_LINES\b/.test(line) || /\bprint\s*:?\s*["'`]/i.test(before)) return true;
  const backticks = (before.match(/`/g) ?? []).length;
  return backticks % 2 === 1;
}

function stripDiffLines(text: string): string {
  const out: string[] = [];
  let inHunk = false;
  for (const line of text.split('\n')) {
    if (/^(?:diff --git |@@\s)/.test(line)) { inHunk = true; continue; }
    if (inHunk) {
      if (/^(?:[ +-]|$|\\|index |--- |\+\+\+ )/.test(line)) continue;
      inHunk = false;
    }
    if (/^[+-]/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n');
}

function matchFullSpecialistSkip(src: string, empty: RegExp, allowVariants: boolean): 'canonical' | 'variant' | null {
  const m = findUnquotedMatch(src, empty);
  if (m && m.index !== undefined) {
    const before = src.slice(Math.max(0, m.index - 24), m.index).trimEnd();
    if (!allowVariants || (!SUBSET_SKIP_PREFIX.test(before) && !NEGATED_SKIP_PREFIX.test(before) && !isNamedOrListSkipRest(m.groups?.names ?? '', 0))) return 'canonical';
  }
  if (!allowVariants) return null;
  for (const re of SPECIALIST_SKIP_VARIANTS) {
    const hit = findUnquotedMatch(src, re);
    if (!hit || hit.index === undefined) continue;
    const before = src.slice(Math.max(0, hit.index - 24), hit.index).trimEnd();
    if (!SUBSET_SKIP_PREFIX.test(before) && !NEGATED_SKIP_PREFIX.test(before) && !isNamedOrListSkipRest(src, hit.index + hit[0].length)) return 'variant';
  }
  return null;
}

function requiredScopeSpecialists(
  run: TranscriptEvent[],
  size: number | null,
  deepOverride = false,
  prodSize: number | null = null,
): string[] {
  const req: string[] = [];
  const add = (name: string) => { if (!req.includes(name)) req.push(name); };
  const sm = bashScopeValue(run, 'SCOPE_STATE_MACHINE')?.toLowerCase() ?? null;
  const changedPaths = bashChangedPaths(run);
  const effectiveProd = prodSize !== null && changedPaths !== null && changedPaths.length > 0 && !changedPaths.some(isTestPath)
    ? (size !== null ? Math.max(prodSize, size) : prodSize)
    : (prodSize ?? size);
  const exceedsSinglePass = effectiveProd === null || effectiveProd >= SINGLE_PASS_LINE_LIMIT || (size !== null && size >= SINGLE_PASS_TOTAL_LINE_LIMIT);
  const hasAuthScope = bashScopeValue(run, 'SCOPE_AUTH')?.toLowerCase() === 'true';
  const hasMigScope = bashScopeValue(run, 'SCOPE_MIGRATIONS')?.toLowerCase() === 'true';
  const hasApiScope = bashScopeValue(run, 'SCOPE_API')?.toLowerCase() === 'true';
  const pathHighRisk = changedPaths !== null && detectHighRiskTriggers({
    changedPaths,
    diffLines: size ?? 0,
    ...(effectiveProd !== null ? { prodDiffLines: effectiveProd } : {}),
    deep: deepOverride,
  }).highRiskTriggers.length > 0;
  const isLarge = size !== null && size > 300 && (exceedsSinglePass || hasAuthScope || hasMigScope || hasApiScope || pathHighRisk || deepOverride);
  const smRequired = sm === 'true' || (isLarge && sm === 'unknown');
  if (size !== null && size < 50) {
    if (smRequired) add('state-machines');
    return req;
  }
  if (hasAuthScope) add('security');
  if (hasMigScope) add('data-migration');
  if (smRequired) add('state-machines');
  if (hasApiScope) add('api-contract');
  if ((exceedsSinglePass || req.length > 0 || pathHighRisk || deepOverride) && bashScopeValue(run, 'SCOPE_FRONTEND')?.toLowerCase() === 'true') add('design');
  return req;
}

function inferredSpecialistDispatches(agents: ToolUse[], excluded: string[] = []): string[] {
  const skip = new Set(excluded.flatMap(n => {
    const norm = n.toLowerCase().replace(/[\s_]+/g, '-');
    return norm === 'cross-cutting' || norm === 'red-team' ? ['cross-cutting', 'red-team'] : [norm];
  }));
  const found: string[] = [];
  for (const a of agents) {
    const text = agentText(a);
    const checklist = SPECIALIST_CHECKLIST_RE.exec(text);
    if (checklist) {
      const name = (checklist[1] ? checklist[1].toLowerCase() : 'design').replace(/[\s_]+/g, '-');
      if (!skip.has(name) && !found.includes(name)) found.push(name);
      continue;
    }
    const role = SPECIALIST_ROLE_RE.exec(text);
    if (role) {
      const name = role[1].toLowerCase().replace(/[\s_]+/g, '-');
      if (!skip.has(name) && !found.includes(name)) found.push(name);
      continue;
    }
    if (/\bspecialist\s+(?:code\s+)?reviewer\b/i.test(text) && !found.includes('specialist')) {
      found.push('specialist');
    }
  }
  return found;
}

function bashScopeValue(run: TranscriptEvent[], key: string): string | null {
  const re = new RegExp(`^\\s*${escapeRe(key)}=(\\S+)`, 'i');
  let last: string | null = null;
  for (const r of bashResults(run)) {
    for (const line of stripDiffLines(r.text).split('\n')) {
      const m = re.exec(line);
      if (m) last = m[1];
    }
  }
  return last;
}

interface ItemCheck { met: boolean; detail: string; fix: string }

/** Bash tool results in a run, by tool_use id: only a command's own output, never assistant text or a file the model read. */
function bashResults(run: TranscriptEvent[]): Array<{ command: string; text: string; isError: boolean }> {
  const results = new Map(run.filter((e): e is ToolResult => e.kind === 'tool_result').map(e => [e.id, e]));
  return run.flatMap(e => {
    const command = bashCommand(e);
    const res = command === null ? undefined : results.get((e as ToolUse).id);
    return command === null || res === undefined ? [] : [{ command, text: res.text, isError: res.isError }];
  });
}

const REPORT_HEADER_COUNT_RE = /(?:^|\n)[ \t#>*_-]*(?:\*\*|__)?Pre-Landing Review(?:\*\*|__)?[ \t]*:?[^\n]*(?:\n(?![ \t>*_-]*(?:\*\*|__)?\[INFORMATIONAL\])[^\n]{0,120})?\b([1-9]\d*)\s+critical\b(?!\s+(?:path|section|regression|note)\b)/i;
const REPORT_PAREN_COUNT_RE = /\(\s*([1-9]\d*)\s+critical\b/i;
const REPORT_JSON_CRITICAL_RE = /(?:"severity"\s*:\s*"CRITICAL"|"blocking"\s*:\s*true\b|"critical"\s*:\s*[1-9]\d*\b)/i;
const CRITICAL_LEAD_LINE_RE = /^(?:[ \t>*_-]|\d+\.)*(?:\*\*|__)?CRITICAL[ \t]*(?:(?:\*\*|__)?[ \t]*[:—–-]|[:—–-][ \t]*(?:\*\*|__)?)[ \t]*(.*)$/i;
const ZERO_CRITICAL_VALUE_RE = /^(?:(?:none|n\/a)\b|0(?:\s|$|\s+(?:critical|blocking|issues?|findings?|blockers?)\b)|no\s+(?:critical|blocking|issues?|findings?|blockers?)\b)/i;
const INFORMATIONAL_LINE_RE = /^(?:[ \t>*_-]|\d+\.)*(?:\*\*|__)?\[INFORMATIONAL\]|\bblocking\s*:\s*no\b/i;
const PRECISION_GATE_SEG_RE = /(?:^|[\s(`"'])[^\s(`"']*gstack-review-precision["']?\s+gate(?:\s|$)/;
const PRECISION_GATE_ECHO_SEG_RE = /^\s*(?:echo|printf)\b/;
const PATH_LINE_RE = /(?:^|[\s(`"'`])((?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+:\d+|\.?[A-Za-z0-9_-]+\.[A-Za-z0-9]+:\d+)/g;

function stripInlineCode(line: string): string {
  return line.replace(/`[^`]*`/g, ' ');
}

function isCriticalLeadLine(line: string): boolean {
  const m = CRITICAL_LEAD_LINE_RE.exec(line);
  if (!m) return false;
  const cleaned = m[1]!
    .trim()
    .replace(/^(?:\*\*|__)+/, '')
    .trim()
    .replace(/(?:\*\*|__)+$/, '')
    .trim()
    .replace(/^\(([^()]+)\)[.!;:]*$/, '$1')
    .trim();
  if (!cleaned) return false;
  return !ZERO_CRITICAL_VALUE_RE.test(cleaned);
}

function isCriticalFindingLine(line: string): boolean {
  if (INFORMATIONAL_LINE_RE.test(line)) return false;
  const clean = stripInlineCode(line);
  return (
    /^(?:[ \t>*_-]|\d+\.)*(?:\*\*|__)?\[CRITICAL\]/i.test(clean) ||
    /\((?:[^)\n]*,\s*)?blocking\s*:\s*yes\b/i.test(clean) ||
    /^(?:[ \t>*_-]|\d+\.)*blocking\s*:\s*yes\b/i.test(clean) ||
    isCriticalLeadLine(clean)
  );
}

const REPORT_ZERO_HEADER_RE = /(?:Pre-Landing Review(?:\*\*|__)?[ \t]*:?[^\n]*\(\s*0\s+critical\b|Pre-Landing Review(?:\*\*|__)?[ \t]*:[ \t]*No issues found\b)/i;

function scanReportLines(reportText: string): {
  headerCriticalCount: number;
  findingAnchors: Array<string | null>;
  jsonCriticalCount: number;
} {
  let headerCriticalCount = 0;
  const headerMatch = REPORT_HEADER_COUNT_RE.exec(reportText);
  if (headerMatch?.[1]) headerCriticalCount = Math.max(headerCriticalCount, Number(headerMatch[1]));
  const hasExplicitZeroHeader = REPORT_ZERO_HEADER_RE.test(reportText);

  const findingAnchors: Array<string | null> = [];
  let jsonCriticalCount = 0;
  let inCodeFence = false;
  for (const line of reportText.split('\n')) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || /^(?:\{\s*"|\[\s*\{)/.test(trimmed)) {
      if (!hasExplicitZeroHeader && REPORT_JSON_CRITICAL_RE.test(trimmed)) {
        const sevCount = trimmed.match(/"severity"\s*:\s*"CRITICAL"/gi)?.length ?? 0;
        const blkCount = trimmed.match(/"blocking"\s*:\s*true\b/gi)?.length ?? 0;
        const critNum = /"critical"\s*:\s*([1-9]\d*)\b/i.exec(trimmed);
        jsonCriticalCount += Math.max(sevCount, blkCount, critNum ? Number(critNum[1]) : 0, 1);
      }
      continue;
    }
    if (!INFORMATIONAL_LINE_RE.test(line)) {
      const parenMatch = REPORT_PAREN_COUNT_RE.exec(stripInlineCode(line));
      if (parenMatch?.[1]) headerCriticalCount = Math.max(headerCriticalCount, Number(parenMatch[1]));
    }
    if (!isCriticalFindingLine(line)) continue;
    PATH_LINE_RE.lastIndex = 0;
    const first = PATH_LINE_RE.exec(line);
    findingAnchors.push(first?.[1] ? normalizeAnchorToken(first[1]) : null);
  }
  return { headerCriticalCount, findingAnchors, jsonCriticalCount };
}

export function reportEmitsCritical(reportText: string): boolean {
  const { headerCriticalCount, findingAnchors, jsonCriticalCount } = scanReportLines(reportText);
  return headerCriticalCount > 0 || findingAnchors.length > 0 || jsonCriticalCount > 0;
}

function normalizeAnchorToken(raw: string): string {
  return raw.replace(/^\.\//, '').replace(/\\/g, '/');
}

function extractBalancedJsonObject(text: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function parseGateAcceptedAnchors(output: string): { acceptedCount: number; anchorCounts: Map<string, number> } | null {
  const jsonStart = /\{\s*"acceptedBlockers"\s*:/.exec(output);
  if (jsonStart) {
    const rawObj = extractBalancedJsonObject(output, jsonStart.index);
    if (rawObj) {
      try {
        const parsed = JSON.parse(rawObj) as { acceptedBlockers?: Array<{ path?: string; line?: number; anchors?: Array<{ path?: string; line?: number }> }> };
        if (!Array.isArray(parsed.acceptedBlockers)) return null;
        const anchorCounts = new Map<string, number>();
        for (const b of parsed.acceptedBlockers) {
          const perBlocker = new Set<string>();
          if (typeof b?.path === 'string' && Number.isInteger(b?.line)) {
            perBlocker.add(normalizeAnchorToken(`${b.path}:${b.line}`));
          }
          if (Array.isArray(b?.anchors)) {
            for (const a of b.anchors) {
              if (typeof a?.path === 'string' && Number.isInteger(a?.line)) {
                perBlocker.add(normalizeAnchorToken(`${a.path}:${a.line}`));
              }
            }
          }
          for (const tok of perBlocker) anchorCounts.set(tok, (anchorCounts.get(tok) ?? 0) + 1);
        }
        return { acceptedCount: parsed.acceptedBlockers.length, anchorCounts };
      } catch {
        return null;
      }
    }
  }
  if (!/(?:^|\n)\s*Pre-Landing Review:/.test(output)) return null;
  const countMatch = /Pre-Landing Review:[^\n]*\(\s*(\d+)\s+critical\b/i.exec(output);
  const { findingAnchors } = scanReportLines(output);
  const anchorCounts = new Map<string, number>();
  for (const a of findingAnchors) {
    if (a) anchorCounts.set(a, (anchorCounts.get(a) ?? 0) + 1);
  }
  const acceptedCount = countMatch ? Number(countMatch[1]) : findingAnchors.length;
  return { acceptedCount, anchorCounts };
}

function commandInvokesPrecisionGate(command: string): boolean {
  const segments = command.split(/\|\||&&|[|;\n]/);
  return segments.some(seg => !PRECISION_GATE_ECHO_SEG_RE.test(seg) && PRECISION_GATE_SEG_RE.test(seg));
}

function ranPrecisionGate(run: TranscriptEvent[], reportText: string): boolean {
  const { headerCriticalCount, findingAnchors, jsonCriticalCount } = scanReportLines(reportText);
  const reportedCount = Math.max(findingAnchors.length, headerCriticalCount, jsonCriticalCount, 1);
  const reportedAnchorCounts = new Map<string, number>();
  for (const a of findingAnchors) {
    if (a) reportedAnchorCounts.set(a, (reportedAnchorCounts.get(a) ?? 0) + 1);
  }
  for (const r of bashResults(run)) {
    if (r.isError) continue;
    if (!commandInvokesPrecisionGate(r.command)) continue;
    const parsed = parseGateAcceptedAnchors(r.text);
    if (!parsed || parsed.acceptedCount < reportedCount) continue;
    if (reportedAnchorCounts.size > 0 && parsed.anchorCounts.size > 0) {
      let allMatched = true;
      for (const [anchor, need] of reportedAnchorCounts) {
        if ((parsed.anchorCounts.get(anchor) ?? 0) < need) {
          allMatched = false;
          break;
        }
      }
      if (!allMatched) continue;
    }
    return true;
  }
  return false;
}

function codexLoadedPrePrecisionSkill(run: TranscriptEvent[]): boolean {
  for (const e of run) {
    if (e.kind !== 'tool_result' && e.kind !== 'meta') continue;
    if (e.text.includes('## Done means') && /Pre-Landing Review/i.test(e.text)) {
      return !e.text.includes(PRECISION_GATE_COMMAND);
    }
  }
  return false;
}

/** The largest N a Bash result printed on a line matching marker (a marker with N), or null when none did. */
function bashCount(run: TranscriptEvent[], marker: string): number | null {
  const re = new RegExp(`^\\s*(?:${markerPattern(marker).source})`, 'i');
  const counts = bashResults(run).flatMap(r => r.text.split('\n').map(l => re.exec(l)?.groups?.count).filter((c): c is string => !!c).map(Number));
  return counts.length ? Math.max(...counts) : null;
}

const DIFF_BASE_UNAVAILABLE_RE = /^\s*DIFF_BASE:\s*unavailable\b/im;

/** Like bashCount, but strips git diff hunks first and resets on DIFF_BASE: unavailable so stale or spoofed sizes never qualify. */
function bashCountNonDiff(run: TranscriptEvent[], marker: string): number | null {
  const re = new RegExp(`^\\s*(?:${markerPattern(marker).source})`, 'i');
  let maxCount: number | null = null;
  for (const r of bashResults(run)) {
    const cleaned = stripDiffLines(r.text);
    for (const line of cleaned.split('\n')) {
      if (DIFF_BASE_UNAVAILABLE_RE.test(line)) { maxCount = null; continue; }
      const c = re.exec(line)?.groups?.count;
      if (c) maxCount = maxCount === null ? Number(c) : Math.max(maxCount, Number(c));
    }
  }
  return maxCount;
}

const PRECISION_SELECT_SEG_RE = /(?:^|[\s(`"'])[^\s(`"']*gstack-review-precision["']?\s+select(?:\s|$)/;
const REVIEW_LOG_SEG_RE = /(?:^|[\s(`"'])[^\s(`"']*gstack-review-log["']?(?:\s|$)/;
const INLINE_EDGE_CASE_HEADER_RE = /^[ \t>*#_-]*(?:\*\*|__)?edge-case\s+audit\s*\(\s*inline\b[^)\n]*\)(?:\*\*|__)?[ \t]*:?[ \t]*(.*)$/im;
const INLINE_EDGE_CASE_INCOMPLETE_RE = /\b(?:unable\s+to\s+complete|could\s+not\s+complete|cannot\s+complete|audit\s+(?:failed|skipped|incomplete|unavailable|aborted|not\s+run|did\s+not\s+run|timed?\s+out)|incomplete|unavailable|not\s+run|did\s+not\s+run|timed?\s+out|aborted|missing\s+coverage)\b|^\s*(?:skipped|failed|error|unable)\b/im;
const INLINE_EDGE_CASE_OUTCOME_RE = /\b(?:no\s+findings|no\s+issues|0\s+findings|clean|fixable|investigate|severity\s*:|blocks\s*:|recommendation\s*:|critical|informational)\b|:\d+\b/i;
const DEEP_REVIEW_FLAG_RE = /(?:^|[\s"'`(>])--(?:deep|all-specialists|security|testing|performance|data-migration|api-contract|design|simplification|maintainability|state-machines|cross-cutting|red-team)(?=$|[\s"'`),.;<])/i;
const DEEP_REVIEW_PHRASE_RE = /\b(?:full\s+review|structured\s+review|p1\s+gate)\b/gi;
const DOUBLE_NEGATION_PREFIX_RE = /\b(?:never|don'?t|do\s+not|not|no)\s+(?:skip(?:ping)?|avoid(?:ing)?|omit(?:ting)?|drop(?:ping)?)(?:\s+(?:a|an|the))?\s*$/i;
const NEGATED_OVERRIDE_PREFIX_RE = /\b(?:no(?:\s+need\s+(?:for|to))?|not|don'?t|do\s+not|without|skip(?:ping)?|avoid(?:ing)?|never)(?:\s+(?:a|an|the|run|running|do|doing|need|want))?\s*$/i;

function commandSegments(command: string, segRe: RegExp): string[] {
  return command.split(/\|\||&&|[|;\n]/).filter(seg => !PRECISION_GATE_ECHO_SEG_RE.test(seg) && segRe.test(seg));
}

function commandInvokesSegment(command: string, segRe: RegExp): boolean {
  return commandSegments(command, segRe).length > 0;
}

interface ParsedPrecisionSelect {
  smallLowRisk: boolean;
  repoBacked: boolean;
  edgeCaseAuditMode?: string;
  prodDiffLines?: number;
  testDiffLines?: number;
  totalDiffLines?: number;
  highRiskTriggers?: string[];
}

function parsePrecisionSelect(run: TranscriptEvent[]): ParsedPrecisionSelect | null {
  let last: ParsedPrecisionSelect | null = null;
  for (const r of bashResults(run)) {
    const cleaned = stripDiffLines(r.text);
    if (DIFF_BASE_UNAVAILABLE_RE.test(cleaned)) last = null;
    if (r.isError) continue;
    const selectSegs = commandSegments(r.command, PRECISION_SELECT_SEG_RE);
    if (!selectSegs.length) continue;
    const repoBacked = selectSegs.every(seg => /(?:^|\s)--diff-base(?:=\S+|\s+\S+)/.test(seg));
    const m = /\{\s*"(?:selected|smallLowRisk|reviewMode)"\s*:/.exec(cleaned);
    if (!m) continue;
    const raw = extractBalancedJsonObject(cleaned, m.index);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.smallLowRisk === 'boolean') {
        const num = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined);
        last = {
          smallLowRisk: parsed.smallLowRisk,
          repoBacked,
          edgeCaseAuditMode: typeof parsed.edgeCaseAuditMode === 'string' ? parsed.edgeCaseAuditMode : undefined,
          prodDiffLines: num(parsed.prodDiffLines),
          testDiffLines: num(parsed.testDiffLines),
          totalDiffLines: num(parsed.totalDiffLines),
          highRiskTriggers: Array.isArray(parsed.highRiskTriggers)
            ? parsed.highRiskTriggers.filter((x): x is string => typeof x === 'string')
            : undefined,
        };
      }
    } catch { /* ignore malformed output */ }
  }
  return last;
}

function evaluateSmallLowRiskInline(
  run: TranscriptEvent[],
  deepOverride: boolean,
  spec: { marker: string; under: number; total_marker?: string; total_under?: number },
): { qualified: boolean; label: string; prodSize: number | null; totalSize: number | null } {
  if (deepOverride) return { qualified: false, label: '', prodSize: null, totalSize: null };
  const rawProd = bashCountNonDiff(run, spec.marker);
  const rawTotal = spec.total_marker ? bashCountNonDiff(run, spec.total_marker) : rawProd;
  const selectInfo = parsePrecisionSelect(run);
  const changedPaths = bashChangedPaths(run);

  let effectiveTotal = rawTotal;
  if (selectInfo?.totalDiffLines !== undefined) {
    if (effectiveTotal !== null) effectiveTotal = Math.max(effectiveTotal, selectInfo.totalDiffLines);
    else if (selectInfo.repoBacked) effectiveTotal = selectInfo.totalDiffLines;
  }

  let effectiveProd = rawProd;
  if (selectInfo?.prodDiffLines !== undefined) {
    if (effectiveProd !== null) effectiveProd = Math.max(effectiveProd, selectInfo.prodDiffLines);
    else if (selectInfo.repoBacked) effectiveProd = selectInfo.prodDiffLines;
  }
  if (effectiveProd === null && spec.total_marker && effectiveTotal !== null && effectiveTotal < spec.under) {
    effectiveProd = effectiveTotal;
  }

  if (effectiveProd === null || effectiveTotal === null) {
    return { qualified: false, label: '', prodSize: effectiveProd, totalSize: effectiveTotal };
  }
  if (effectiveProd > effectiveTotal) {
    return { qualified: false, label: '', prodSize: effectiveProd, totalSize: effectiveTotal };
  }
  if (changedPaths !== null && changedPaths.length > 0 && !changedPaths.some(isTestPath)) {
    effectiveProd = Math.max(effectiveProd, effectiveTotal);
  }
  const withinProd = effectiveProd < spec.under;
  const withinTotal = spec.total_under === undefined || effectiveTotal < spec.total_under;
  if (!withinProd || !withinTotal) {
    return { qualified: false, label: '', prodSize: effectiveProd, totalSize: effectiveTotal };
  }

  const scope: Record<string, string | undefined> = Object.fromEntries(
    ['SCOPE_AUTH', 'SCOPE_MIGRATIONS', 'SCOPE_API', 'SCOPE_STATE_MACHINE'].map(
      k => [k, bashScopeValue(run, k) ?? undefined],
    ),
  );
  const hasRiskVerification = Boolean(selectInfo?.repoBacked) || (changedPaths !== null && changedPaths.length > 0);
  const selectAllowsInline = selectInfo === null || (
    selectInfo.smallLowRisk === true &&
    selectInfo.edgeCaseAuditMode === 'inline' &&
    (selectInfo.highRiskTriggers === undefined || selectInfo.highRiskTriggers.length === 0)
  );
  const risk = detectHighRiskTriggers({
    changedPaths: changedPaths ?? [],
    diffLines: effectiveTotal,
    prodDiffLines: effectiveProd,
    scope,
  });
  const qualified = hasRiskVerification && selectAllowsInline && risk.highRiskTriggers.length === 0;
  const prodLabel = spec.marker.replace(/\bN\b/, String(effectiveProd));
  const label = spec.total_marker && spec.total_under !== undefined
    ? `${prodLabel} < ${spec.under}, ${spec.total_marker.replace(/\bN\b/, String(effectiveTotal))} < ${spec.total_under}`
    : `${prodLabel} < ${spec.under}`;
  return { qualified, label, prodSize: effectiveProd, totalSize: effectiveTotal };
}

function bashChangedPaths(run: TranscriptEvent[]): string[] | null {
  let last: string[] | null = null;
  for (const r of bashResults(run)) {
    for (const line of stripDiffLines(r.text).split('\n')) {
      if (DIFF_BASE_UNAVAILABLE_RE.test(line)) { last = null; continue; }
      const m = /^\s*CHANGED_PATHS:\s*(.*)$/i.exec(line);
      if (m) last = m[1].split(',').map(s => s.trim()).filter(Boolean);
    }
  }
  return last;
}

function inlineEdgeCaseAuditRan(run: TranscriptEvent[], texts: string[]): boolean {
  let lastLogState: 'completed' | 'failed' | null = null;
  for (const r of bashResults(run)) {
    if (r.isError) continue;
    const stripped = stripShellHeredocs(stripShellComments(r.command)).code;
    const safeVars = extractSafeTempVars(stripped);
    const spans = splitShellSegmentsWithOps(stripped);
    for (let i = 0; i < spans.length; i++) {
      const seg = spans[i]!;
      if (PRECISION_GATE_ECHO_SEG_RE.test(seg.text) || !segmentInvokesCommand(seg.text, REVIEW_LOG_CMD_TOKEN_RE)) continue;
      if (!isReviewLogSegmentExecuted(stripped, spans, i, r.text, safeVars)) continue;
      const rec = extractReviewLogJson(seg.text, stripped.slice(0, seg.start));
      if (!rec || rec.skill !== 'edge-case-audit' || rec.source !== 'in-host') continue;
      const status = typeof rec.status === 'string' ? rec.status.trim() : '';
      if (rec.completed === false || REVIEW_LOG_FAILED_STATUS_RE.test(status)) {
        lastLogState = 'failed';
      } else if (rec.completed === true || REVIEW_LOG_COMPLETED_STATUS_RE.test(status)) {
        lastLogState = 'completed';
      }
    }
  }
  if (lastLogState === 'failed') return false;
  if (lastLogState === 'completed') return true;
  return texts.some(t => {
    const m = INLINE_EDGE_CASE_HEADER_RE.exec(t);
    if (!m || m.index === undefined) return false;
    const sameLine = m[1]?.trim() ?? '';
    const afterStart = m.index + m[0].length;
    const rest = t.slice(afterStart);
    const nextHeading = rest.search(/^\s*(?:#{1,6}\s+|Pre-Landing Review\b)/m);
    const section = (sameLine + '\n' + (nextHeading >= 0 ? rest.slice(0, nextHeading) : rest)).trim();
    if (!section) return false;
    if (INLINE_EDGE_CASE_INCOMPLETE_RE.test(section)) return false;
    return INLINE_EDGE_CASE_OUTCOME_RE.test(section);
  });
}

function textRequestsDeepReview(text: string): boolean {
  if (DEEP_REVIEW_FLAG_RE.test(text)) return true;
  for (const m of text.matchAll(DEEP_REVIEW_PHRASE_RE)) {
    const idx = m.index ?? 0;
    const prefix = text.slice(Math.max(0, idx - 40), idx);
    if (DOUBLE_NEGATION_PREFIX_RE.test(prefix) || !NEGATED_OVERRIDE_PREFIX_RE.test(prefix)) return true;
  }
  return false;
}

function promptRequestsDeepReview(events: TranscriptEvent[], load: SkillLoad): boolean {
  const loadEvent = events[load.at];
  if (loadEvent && isToolUse(loadEvent) && loadEvent.name === 'Skill' && typeof loadEvent.input.args === 'string' && textRequestsDeepReview(loadEvent.input.args)) {
    return true;
  }
  for (let i = load.at; i >= 0; i--) {
    const e = events[i];
    if (e.kind === 'prompt') return textRequestsDeepReview(e.text);
  }
  return false;
}

function stripShellComments(command: string): string {
  let out = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let atTokenStart = true;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escaped) { out += ch; escaped = false; atTokenStart = false; continue; }
    if (quote === "'") { out += ch; if (ch === "'") quote = null; atTokenStart = false; continue; }
    if (quote === '"') { out += ch; if (ch === '\\') escaped = true; else if (ch === '"') quote = null; atTokenStart = false; continue; }
    if (ch === '\\') { out += ch; escaped = true; atTokenStart = false; continue; }
    if (ch === "'" || ch === '"') { out += ch; quote = ch; atTokenStart = false; continue; }
    if (ch === '#' && atTokenStart) {
      while (i < command.length && command[i] !== '\n') i++;
      if (i < command.length && command[i] === '\n') out += '\n';
      atTokenStart = true;
      continue;
    }
    out += ch;
    atTokenStart = /[\s;|&()\n]/.test(ch);
  }
  return out;
}

interface ShellHeredocSpan {
  headerPos: number;
  body: string;
}

function stripShellHeredocs(stripped: string): { code: string; heredocs: ShellHeredocSpan[] } {
  const lines = stripped.split('\n');
  const codeLines: string[] = [];
  const heredocs: ShellHeredocSpan[] = [];
  const pending: Array<{ delim: string; stripTabs: boolean; headerPos: number; bodyLines: string[] }> = [];
  let offset = 0;
  for (const line of lines) {
    const lineStart = offset;
    offset += line.length + 1;
    if (pending.length > 0) {
      const cur = pending[0]!;
      const candidate = cur.stripTabs ? line.replace(/^\t+/, '') : line;
      if (candidate === cur.delim) {
        heredocs.push({ headerPos: cur.headerPos, body: cur.bodyLines.join('\n') });
        pending.shift();
      } else {
        cur.bodyLines.push(line);
      }
      codeLines.push('');
      continue;
    }
    codeLines.push(line);
    let quote: "'" | '"' | null = null;
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (escaped) { escaped = false; continue; }
      if (quote === "'") { if (ch === "'") quote = null; continue; }
      if (quote === '"') { if (ch === '\\') escaped = true; else if (ch === '"') quote = null; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === '<' && line[i + 1] === '<') {
        if (line[i + 2] === '<') { i += 2; continue; }
        let j = i + 2;
        let stripTabs = false;
        if (line[j] === '-') { stripTabs = true; j++; }
        while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++;
        let delim = '';
        let dq: "'" | '"' | null = null;
        while (j < line.length) {
          const c = line[j]!;
          if (dq) { if (c === dq) dq = null; else delim += c; j++; continue; }
          if (c === '\\' && j + 1 < line.length) { delim += line[j + 1]!; j += 2; continue; }
          if (c === "'" || c === '"') { dq = c; j++; continue; }
          if (/[\s;|&()<>]/.test(c)) break;
          delim += c;
          j++;
        }
        if (delim) pending.push({ delim, stripTabs, headerPos: lineStart, bodyLines: [] });
        i = j - 1;
      }
    }
  }
  for (const cur of pending) heredocs.push({ headerPos: cur.headerPos, body: cur.bodyLines.join('\n') });
  return { code: codeLines.join('\n'), heredocs };
}

function splitShellSegments(command: string): string[] {
  const segs: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escaped) { cur += ch; escaped = false; continue; }
    if (quote === "'") { cur += ch; if (ch === "'") quote = null; continue; }
    if (quote === '"') { cur += ch; if (ch === '\\') escaped = true; else if (ch === '"') quote = null; continue; }
    if (ch === '\\') { cur += ch; escaped = true; continue; }
    if (ch === "'" || ch === '"') { cur += ch; quote = ch; continue; }
    if (ch === ';' || ch === '\n') { segs.push(cur); cur = ''; continue; }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) { segs.push(cur); cur = ''; i++; continue; }
    if (ch === '|') { segs.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur) segs.push(cur);
  return segs;
}

function extractProbeVarNames(stripped: string): Set<string> {
  const vars = new Set<string>();
  const re = /(?:^|[\s;(&|\n])(?:(?:local|export)\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|([^\s;|&)\n]*))/g;
  for (const m of stripped.matchAll(re)) {
    const name = m[1];
    const val = (m[2] ?? m[3] ?? m[4] ?? '').trim();
    if (!name) continue;
    if (/(?:^|\/)gstack-codex-probe$/.test(val)) vars.add(name);
    else vars.delete(name);
  }
  return vars;
}

function segmentInvokesCommand(seg: string, cmdTokenRe: RegExp, argRe?: RegExp): boolean {
  let s = seg.trim();
  while (s.startsWith('{') || s.startsWith('(')) s = s.slice(1).trimStart();
  if (s.startsWith('!')) s = s.slice(1).trimStart();
  while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+/.test(s)) {
    s = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+/, '');
  }
  const m = /^(?:"([^"]+)"|'([^']+)'|([^\s;|&()]+))([\s\S]*)$/.exec(s);
  if (!m) return false;
  const cmdTok = (m[1] ?? m[2] ?? m[3] ?? '').trim();
  const rest = (m[4] ?? '').trim();
  if (!cmdTokenRe.test(cmdTok)) return false;
  return argRe ? argRe.test(rest) : true;
}

function probeCmdTokenRe(probeVars: Set<string>): RegExp {
  const parts = ['(?:^|/)gstack-codex-probe$'];
  for (const v of probeVars) {
    const ev = escapeRe(v);
    parts.push('^\\$(?:\\{' + ev + '\\}|' + ev + ')$');
  }
  return new RegExp(parts.join('|'));
}

// Disjoint redirect alternatives prevent catastrophic backtracking on repeated redirects:
// digit-prefixed redirects require leading whitespace; non-digit operators start with <, >, or &.
const CHECK_AUTH_SUBCMD_RE = /^check-auth(?:(?:[ \t]+\d+(?:>>?|<>|<&|>&|<)|[ \t]*(?:>>?|<>|<&|>&|<|&>>?))[ \t]*(?:'[^']*'|"[^"]*"|[^\s;|&()<>'"]+))*[ \t]*$/;

interface ShellSegmentWithOp {
  text: string;
  start: number;
  end: number;
  prevOp: 'start' | ';' | '\n' | '&&' | '||' | '|';
  nextPipe: boolean;
}

function splitShellSegmentsWithOps(stripped: string): ShellSegmentWithOp[] {
  const out: ShellSegmentWithOp[] = [];
  let segStart = 0;
  let prevOp: ShellSegmentWithOp['prevOp'] = 'start';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const push = (end: number, nextPipe: boolean) => {
    const raw = stripped.slice(segStart, end);
    const lead = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    if (trimmed) out.push({ text: trimmed, start: segStart + lead, end: segStart + lead + trimmed.length, prevOp, nextPipe });
  };
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]!;
    if (escaped) { escaped = false; continue; }
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') { if (ch === '\\') escaped = true; else if (ch === '"') quote = null; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === ';' || ch === '\n') { push(i, false); segStart = i + 1; prevOp = ch; continue; }
    if (ch === '&' && stripped[i + 1] === '&') { push(i, false); segStart = i + 2; prevOp = '&&'; i++; continue; }
    if (ch === '|' && stripped[i + 1] === '|') { push(i, false); segStart = i + 2; prevOp = '||'; i++; continue; }
    if (ch === '|') { push(i, true); segStart = i + 1; prevOp = '|'; continue; }
  }
  push(stripped.length, false);
  return out;
}

function stripLeadingShellKeyword(seg: string): string {
  let s = seg.trim();
  while (/^(?:then|do|else)(?:\s+|$)/.test(s)) s = s.replace(/^(?:then|do|else)\s*/, '');
  return s;
}

function extractSingleCmdSub(rhs: string): string | null {
  const s = rhs.trim();
  if (s.startsWith('`') && s.endsWith('`') && s.length >= 2) {
    const inner = s.slice(1, -1);
    return inner.includes('`') ? null : inner;
  }
  if (!s.startsWith('$(') || !s.endsWith(')')) return null;
  let depth = 0;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 1; i < s.length; i++) {
    const ch = s[i]!;
    if (escaped) { escaped = false; continue; }
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') { if (ch === '\\') escaped = true; else if (ch === '"') quote = null; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i === s.length - 1 ? s.slice(2, -1) : null;
    }
  }
  return null;
}

function isExitStatusRhs(rawRhs: string): boolean {
  if (rawRhs.startsWith("'")) return false;
  const unquoted = rawRhs.startsWith('"') && rawRhs.endsWith('"') ? rawRhs.slice(1, -1) : rawRhs;
  return unquoted === '$?' || unquoted === '${?}';
}

function analyzeProbeExitState(
  priorCommand: string,
  subcmdRe: RegExp,
  probeVars: Set<string>,
): { lastCmdIsMatchingProbe: boolean; exitVars: Set<string> } {
  const tokRe = probeCmdTokenRe(probeVars);
  const exitVars = new Set<string>();
  const zeroInitVars = new Set<string>();
  let lastCmdIsMatchingProbe = false;
  for (const seg of splitShellSegmentsWithOps(priorCommand)) {
    const prevWasProbe = lastCmdIsMatchingProbe;
    const s = stripLeadingShellKeyword(seg.text);
    const cmdSubM = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]+)$/.exec(s);
    const cmdSubInner = cmdSubM ? extractSingleCmdSub(cmdSubM[2]!) : null;
    if (cmdSubM && cmdSubInner !== null) {
      const varName = cmdSubM[1]!;
      exitVars.delete(varName);
      zeroInitVars.delete(varName);
      const innerSegs = splitShellSegmentsWithOps(cmdSubInner);
      const lastInner = innerSegs[innerSegs.length - 1];
      const innerText = lastInner ? stripLeadingShellKeyword(lastInner.text) : '';
      lastCmdIsMatchingProbe = Boolean(
        !seg.nextPipe && seg.prevOp !== '&&' && seg.prevOp !== '||' &&
        lastInner && !lastInner.nextPipe && lastInner.prevOp !== '&&' && lastInner.prevOp !== '||' &&
        !isNegatedPipeline(innerText) && segmentInvokesCommand(innerText, tokRe, subcmdRe),
      );
      continue;
    }
    const plainAssign = /^(?:(?:local|export)\s+)?([A-Za-z_][A-Za-z0-9_]*)=([^\s;|&)\n]+)$/.exec(s);
    if (plainAssign) {
      const varName = plainAssign[1]!;
      const rawRhs = plainAssign[2]!;
      if (isExitStatusRhs(rawRhs)) {
        const directCapture = seg.prevOp !== '&&' && seg.prevOp !== '||';
        const fallbackCapture = seg.prevOp === '||' && zeroInitVars.has(varName);
        if (!seg.nextPipe && prevWasProbe && (directCapture || fallbackCapture)) exitVars.add(varName);
        else exitVars.delete(varName);
        zeroInitVars.delete(varName);
      } else if (/^["']?0["']?$/.test(rawRhs) && seg.prevOp !== '&&' && seg.prevOp !== '||') {
        zeroInitVars.add(varName);
        exitVars.delete(varName);
      } else if (/^["']?[1-9]\d*["']?$/.test(rawRhs) && seg.prevOp === '||' && prevWasProbe && zeroInitVars.has(varName)) {
        exitVars.add(varName);
        zeroInitVars.delete(varName);
      } else {
        exitVars.delete(varName);
        zeroInitVars.delete(varName);
      }
      lastCmdIsMatchingProbe = false;
      continue;
    }
    lastCmdIsMatchingProbe = Boolean(
      !seg.nextPipe && seg.prevOp !== '&&' && seg.prevOp !== '||' &&
      !isNegatedPipeline(s) && segmentInvokesCommand(s, tokRe, subcmdRe),
    );
  }
  return { lastCmdIsMatchingProbe, exitVars };
}

function splitTopLevelOr(expr: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < expr.length - 1; i++) {
    const ch = expr[i]!;
    if (escaped) { escaped = false; continue; }
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') { if (ch === '\\') escaped = true; else if (ch === '"') quote = null; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '|' && expr[i + 1] === '|') {
      parts.push(expr.slice(start, i).trim());
      start = i + 2;
      i++;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts.filter(Boolean);
}

function condComparesRefNonZero(cond: string, refPattern: string): boolean {
  if (/\s-o\s/.test(cond)) return false;
  const lhsNonZero = new RegExp(`["']?${refPattern}["']?\\s*(?:-ne\\s+["']?0["']?|!=\\s*["']?0["']?|-eq\\s+["']?[1-9]\\d*["']?|==?\\s*["']?[1-9]\\d*["']?|-gt\\s+["']?0["']?)`);
  const rhsNonZero = new RegExp(`(?:["']?0["']?\\s*(?:-ne|!=|-lt)|["']?[1-9]\\d*["']?\\s*(?:-eq|==?))\\s*["']?${refPattern}["']?`);
  return lhsNonZero.test(cond) || rhsNonZero.test(cond);
}

function exprInvokesProbeSubcmd(expr: string, subcmdRe: RegExp, probeVars: Set<string>): boolean {
  const tokRe = probeCmdTokenRe(probeVars);
  return splitShellSegments(expr).some(seg => segmentInvokesCommand(seg, tokRe, subcmdRe));
}

function exprChecksExitOf(priorCommand: string, cond: string, subcmdRe: RegExp, probeVars: Set<string>): boolean {
  const state = analyzeProbeExitState(priorCommand, subcmdRe, probeVars);
  const refs: string[] = [];
  if (state.lastCmdIsMatchingProbe) refs.push('\\$(?:\\{\\?\\}|\\?)');
  for (const v of state.exitVars) refs.push('\\$(?:\\{' + escapeRe(v) + '\\}|' + escapeRe(v) + ')');
  if (!refs.length) return false;
  const disjuncts = splitTopLevelOr(cond);
  if (!disjuncts.length) return false;
  return disjuncts.every(part => refs.some(ref => condComparesRefNonZero(part, ref)));
}

function extractCodexConfigVars(priorCommand: string): Set<string> {
  const vars = new Set<string>();
  for (const seg of splitShellSegmentsWithOps(priorCommand)) {
    const s = stripLeadingShellKeyword(seg.text);
    const m = /^(?:(?:local|export)\s+)?([A-Za-z_][A-Za-z0-9_]*)=([\s\S]+)$/.exec(s);
    if (!m) continue;
    const varName = m[1]!;
    const inner = extractSingleCmdSub(m[2]!);
    if (inner !== null && /gstack-config\b[^\n]*\bcodex_reviews\b/.test(inner)) vars.add(varName);
    else vars.delete(varName);
  }
  return vars;
}

function hasTopLevelLogicalOp(expr: string, op: '||' | '&&'): boolean {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < expr.length - 1; i++) {
    const ch = expr[i]!;
    if (escaped) { escaped = false; continue; }
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') { if (ch === '\\') escaped = true; else if (ch === '"') quote = null; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === op[0] && expr[i + 1] === op[1]) return true;
  }
  return false;
}

function isNegatedPipeline(expr: string): boolean {
  const t = expr.trimStart();
  return t.startsWith('!') && (t.length === 1 || /[\s"'$({/]/.test(t[1]!));
}

function guardMatchesMode(
  cond: string,
  polarity: 'positive' | 'negative',
  modeName: string,
  probeVars: Set<string>,
  priorCommand: string,
): boolean {
  const c = cond.trim();
  if (!c) return false;
  if (polarity === 'positive' && /\|\|\s*(?:true|:)(?:$|\s|;)/.test(c)) return false;
  if (polarity === 'negative' && /&&\s*false(?:$|\s|;)/.test(c)) return false;
  const tokRe = probeCmdTokenRe(probeVars);
  const segs = splitShellSegments(c);
  const hasNegatedSubcmd = (sub: RegExp) => !hasTopLevelLogicalOp(c, '||') &&
    segs.some(seg => isNegatedPipeline(seg) && segmentInvokesCommand(seg, tokRe, sub));
  const hasPositiveSubcmd = (sub: RegExp) => !hasTopLevelLogicalOp(c, '&&') &&
    segs.some(seg => !isNegatedPipeline(seg) && segmentInvokesCommand(seg, tokRe, sub));
  const codexInstalledRe = /^command\s+-v\s+codex\b|^(?:which|type)\s+(?:-\w+\s+)*codex\b/;
  const hasNegatedCodexInstalled = !hasTopLevelLogicalOp(c, '||') &&
    segs.some(seg => isNegatedPipeline(seg) && codexInstalledRe.test(seg.trim().replace(/^!\s*/, '')));
  const hasPositiveCodexInstalled = !hasTopLevelLogicalOp(c, '&&') &&
    segs.some(seg => !isNegatedPipeline(seg) && codexInstalledRe.test(seg.trim()));
  switch (modeName) {
    case 'not_authed':
      return polarity === 'positive' ? (hasNegatedSubcmd(CHECK_AUTH_SUBCMD_RE) || exprChecksExitOf(priorCommand, c, CHECK_AUTH_SUBCMD_RE, probeVars)) : hasPositiveSubcmd(CHECK_AUTH_SUBCMD_RE);
    case 'not_installed':
      return polarity === 'positive' ? (hasNegatedCodexInstalled || /\[\s*-z\s+["']?\$\(command\s+-v\s+codex/.test(c)) : hasPositiveCodexInstalled;
    case 'sandbox_unavailable': {
      const sub = /^(?:check-sandbox|role-ready)(?:\s|$)/;
      return polarity === 'positive' ? (hasNegatedSubcmd(/^check-sandbox(?:\s|$)/) || exprChecksExitOf(priorCommand, c, sub, probeVars)) : hasPositiveSubcmd(/^check-sandbox(?:\s|$)/);
    }
    case 'disabled': {
      if (polarity !== 'positive') return false;
      if (/\$\{[^}]*:?[-=][^}]*(?:disabled|unreadable)/i.test(c)) return false;
      const disjuncts = splitTopLevelOr(c);
      if (!disjuncts.length || disjuncts.some(p => /\s-o\s/.test(p))) return false;
      const fromConfig = /gstack-config\b[^\n]*\bcodex_reviews\b/.test(c) || /gstack-config\b[^\n]*\bcodex_reviews\b/.test(priorCommand);
      const literalEqRe = /(?:(?<!!)==?\s*["']?(?:disabled|unreadable)["']?|["']?(?:disabled|unreadable)["']?\s*(?<!!)==?)/;
      const noVoiceRef = '(?:\\$GSTACK_NO_VOICE(?=$|[\\s"\'\\]])|\\$\\{GSTACK_NO_VOICE(?::-)?\\})';
      const noVoiceOnRe = new RegExp(
        '(?:["\']?' + noVoiceRef + '["\']?\\s*(?<!!)==?\\s*["\']?(?:1|true)["\']?|["\']?(?:1|true)["\']?\\s*(?<!!)==?\\s*["\']?' + noVoiceRef + '["\']?)(?=$|[\\s\\];&|])',
      );
      return disjuncts.every(part => (fromConfig && literalEqRe.test(part) && !/!=\s*["']?(?:disabled|unreadable)["']?/.test(part)) || noVoiceOnRe.test(part));
    }
    case 'under_codex': {
      if (polarity !== 'positive') return false;
      const disjuncts = splitTopLevelOr(c);
      if (!disjuncts.length || disjuncts.some(p => /\s-o\s/.test(p))) return false;
      const harnessRef = '(?:\\$(?:CODEX_THREAD_ID|CODEX_SANDBOX)(?=$|[\\s"\'\\]])|\\$\\{(?:CODEX_THREAD_ID|CODEX_SANDBOX)(?::-)?\\})';
      const hostRef = '(?:\\$GSTACK_ACTIVE_HOST(?=$|[\\s"\'\\]])|\\$\\{GSTACK_ACTIVE_HOST(?::-)?\\})';
      const nonEmptyHarnessRe = new RegExp('(?:\\[|\\btest)\\s+(?:-n\\s+["\']?' + harnessRef + '["\']?(?=$|[\\s\\];&|])|["\']?' + harnessRef + '["\']?\\s*!=\\s*(?:""|\'\'))');
      const activeCodexRe = new RegExp('(?:\\[|\\btest)\\s+["\']?' + hostRef + '["\']?\\s*(?<!!)==?\\s*["\']?codex["\']?');
      return disjuncts.every(part => nonEmptyHarnessRe.test(part) || activeCodexRe.test(part));
    }
    case 'helper_unavailable': {
      const mentionsProbe = c.includes('gstack-codex-probe') || [...probeVars].some(v => c.includes('$' + v) || c.includes('${' + v + '}')) || /_gstack_helper_error/.test(c);
      if (!mentionsProbe) return false;
      return polarity === 'positive'
        ? /!\s*(?:\[|test)\s+-[xf]\b|\[\s*!\s+-[xf]\b|\[\s*-n\s+["']?\$_gstack_helper_error/.test(c)
        : /(?:\[|test)\s+-[xf]\b/.test(c) && !/!\s*-[xf]\b/.test(c);
    }
    case 'model_unusable':
    case 'broken_install':
    case 'quota_exhausted': {
      const sub = /^(?:probe-model|role-ready)(?:\s|$)/;
      return polarity === 'positive'
        ? (hasNegatedSubcmd(sub) || exprChecksExitOf(priorCommand, c, sub, probeVars))
        : hasPositiveSubcmd(sub);
    }
    case 'unverified':
    case 'unverified (rate_limited)': {
      const sub = /^(?:probe-model|role-ready)(?:\s|$)/;
      if (polarity === 'positive') {
        return hasNegatedSubcmd(sub) || exprChecksExitOf(priorCommand, c, sub, probeVars) ||
          (exprInvokesProbeSubcmd(priorCommand, sub, probeVars) && /\b(?:PROBE_STATE|CODEX_PS|MODEL_)\b/.test(c));
      }
      return hasPositiveSubcmd(sub);
    }
    default:
      return false;
  }
}

interface ShellGuardContext {
  prevOp: 'start' | ';' | '\n' | '&&' | '||' | 'then' | 'else' | 'case-arm';
  prevPipeline: string;
  priorCommand: string;
  frames: Array<
    | { kind: 'if-then'; cond: string; priorCommand: string }
    | { kind: 'if-else'; conds: string[]; priorCommand: string }
    | { kind: 'case-arm'; expr: string; pattern: string; hadZeroArm: boolean; hadEnabledArm: boolean; hadUnsetArm: boolean; priorCommand: string }
  >;
}

function scanShellGuardAt(stripped: string, targetIdx: number): ShellGuardContext {
  type RawFrame =
    | { kind: 'if'; state: 'cond' | 'then' | 'else'; condStart: number; conds: string[]; currentCond: string; priorCommand: string }
    | { kind: 'case'; state: 'expr' | 'pattern' | 'body'; expr: string; pattern: string; hadZeroArm: boolean; hadEnabledArm: boolean; hadUnsetArm: boolean; priorCommand: string };
  const prefix = stripped.slice(0, targetIdx);
  const stack: RawFrame[] = [];
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let segStart = 0;
  let listStart = 0;
  let prevOp: ShellGuardContext['prevOp'] = 'start';
  let prevPipeline = '';
  let word = '';
  let wordStart = -1;
  let atCmdBoundary = true;
  const flushWord = (endIdx: number) => {
    if (!word) return;
    const w = word;
    const wStart = wordStart;
    word = '';
    wordStart = -1;
    if (!atCmdBoundary) {
      const top = stack[stack.length - 1];
      if (top?.kind === 'case' && top.state === 'expr' && w === 'in') {
        top.expr = prefix.slice(segStart, wStart).trim();
        top.state = 'pattern';
        segStart = endIdx; listStart = endIdx;
        atCmdBoundary = true;
      }
      return;
    }
    if (w === 'if') {
      stack.push({ kind: 'if', state: 'cond', condStart: endIdx, conds: [], currentCond: '', priorCommand: prefix.slice(0, wStart) });
      segStart = endIdx; listStart = endIdx; atCmdBoundary = true;
    } else if (w === 'then') {
      const top = stack[stack.length - 1];
      if (top?.kind === 'if' && top.state === 'cond') {
        top.currentCond = prefix.slice(top.condStart, wStart).replace(/[;\s]+$/, '').trim();
        top.conds.push(top.currentCond);
        top.state = 'then';
      }
      prevOp = 'then'; prevPipeline = ''; segStart = endIdx; listStart = endIdx; atCmdBoundary = true;
    } else if (w === 'elif') {
      const top = stack[stack.length - 1];
      if (top?.kind === 'if') { top.state = 'cond'; top.condStart = endIdx; top.currentCond = ''; top.priorCommand = prefix.slice(0, wStart); }
      segStart = endIdx; listStart = endIdx; atCmdBoundary = true;
    } else if (w === 'else') {
      const top = stack[stack.length - 1];
      if (top?.kind === 'if') top.state = 'else';
      prevOp = 'else'; prevPipeline = ''; segStart = endIdx; listStart = endIdx; atCmdBoundary = true;
    } else if (w === 'fi') {
      if (stack[stack.length - 1]?.kind === 'if') stack.pop();
      segStart = endIdx; listStart = endIdx; atCmdBoundary = true;
    } else if (w === 'case') {
      stack.push({ kind: 'case', state: 'expr', expr: '', pattern: '', hadZeroArm: false, hadEnabledArm: false, hadUnsetArm: false, priorCommand: prefix.slice(0, wStart) });
      segStart = endIdx; listStart = endIdx; atCmdBoundary = false;
    } else if (w === 'esac') {
      if (stack[stack.length - 1]?.kind === 'case') stack.pop();
      segStart = endIdx; listStart = endIdx; atCmdBoundary = true;
    } else {
      atCmdBoundary = false;
    }
  };
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i]!;
    if (escaped) { escaped = false; continue; }
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') { if (ch === '\\') escaped = true; else if (ch === '"') quote = null; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === "'" || ch === '"') { flushWord(i); quote = ch; atCmdBoundary = false; continue; }
    if (/[A-Za-z0-9_-]/.test(ch)) { if (!word) wordStart = i; word += ch; continue; }
    flushWord(i);
    const top = stack[stack.length - 1];
    if (ch === ';' && prefix[i + 1] === ';') {
      if (top?.kind === 'case' && top.state === 'body') {
        const alts = top.pattern.split('|').map(a => a.trim());
        if (alts.includes('0')) top.hadZeroArm = true;
        if (alts.includes('enabled')) top.hadEnabledArm = true;
        if (alts.some(a => a === 'unset' || a === '""' || a === "''")) top.hadUnsetArm = true;
        top.state = 'pattern'; top.pattern = '';
      }
      prevOp = ';'; prevPipeline = ''; segStart = i + 2; listStart = i + 2; atCmdBoundary = true; i++; continue;
    }
    if (ch === ')' && top?.kind === 'case' && top.state === 'pattern') {
      top.pattern = prefix.slice(segStart, i).trim().replace(/^\(/, '');
      top.state = 'body'; prevOp = 'case-arm'; prevPipeline = ''; segStart = i + 1; listStart = i + 1; atCmdBoundary = true; continue;
    }
    if (top?.kind === 'case' && top.state === 'expr') continue;
    if (ch === '&' && prefix[i + 1] === '&') { prevPipeline = prefix.slice(listStart, i).trim(); prevOp = '&&'; segStart = i + 2; atCmdBoundary = true; i++; continue; }
    if (ch === '|' && prefix[i + 1] === '|') { prevPipeline = prefix.slice(listStart, i).trim(); prevOp = '||'; segStart = i + 2; atCmdBoundary = true; i++; continue; }
    if (ch === ';' || ch === '\n') { prevOp = ch; prevPipeline = ''; segStart = i + 1; listStart = i + 1; atCmdBoundary = true; continue; }
    if ((ch === '{' || ch === '(') && prefix[i - 1] !== '$') { if (prevOp !== '&&' && prevOp !== '||') { segStart = i + 1; listStart = i + 1; } atCmdBoundary = true; continue; }
    if (ch === '|') atCmdBoundary = true;
  }
  flushWord(prefix.length);
  const frames: ShellGuardContext['frames'] = [];
  for (const f of stack) {
    if (f.kind === 'if' && f.state === 'then') frames.push({ kind: 'if-then', cond: f.currentCond, priorCommand: f.priorCommand });
    else if (f.kind === 'if' && f.state === 'else') frames.push({ kind: 'if-else', conds: f.conds, priorCommand: f.priorCommand });
    else if (f.kind === 'case' && f.state === 'body') frames.push({ kind: 'case-arm', expr: f.expr, pattern: f.pattern, hadZeroArm: f.hadZeroArm, hadEnabledArm: f.hadEnabledArm, hadUnsetArm: f.hadUnsetArm, priorCommand: f.priorCommand });
  }
  return { prevOp, prevPipeline, priorCommand: prefix.slice(0, segStart), frames };
}

function caseArmMatchesMode(
  frame: { expr: string; pattern: string; hadZeroArm: boolean; hadEnabledArm: boolean; hadUnsetArm: boolean; priorCommand: string },
  modeName: string,
  probeVars: Set<string>,
): boolean {
  const rawExpr = frame.expr.trim();
  if (!rawExpr || rawExpr.startsWith("'")) return false;
  const expr = rawExpr.startsWith('"') && rawExpr.endsWith('"') ? rawExpr.slice(1, -1).trim() : rawExpr;
  const alts = frame.pattern.split('|').map(a => a.trim()).filter(Boolean);
  if (!alts.length) return false;
  if (modeName === 'disabled') {
    const cfgVars = extractCodexConfigVars(frame.priorCommand);
    const varM = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(expr);
    const varName = varM?.[1] ?? varM?.[2];
    const directSub = extractSingleCmdSub(expr);
    const exprIsConfig = Boolean(
      (varName && cfgVars.has(varName)) ||
      (directSub !== null && /gstack-config\b[^\n]*\bcodex_reviews\b/.test(directSub)),
    );
    if (!exprIsConfig) return false;
    const patIsDisabled = alts.every(a => a === 'disabled' || a === 'unreadable') || (alts.length === 1 && alts[0] === '*' && frame.hadEnabledArm && frame.hadUnsetArm);
    return patIsDisabled;
  }
  const probeSub: RegExp | null = modeName === 'not_authed'
    ? CHECK_AUTH_SUBCMD_RE
    : modeName === 'sandbox_unavailable'
      ? /^(?:check-sandbox|role-ready)(?:\s|$)/
      : (modeName === 'model_unusable' || modeName === 'broken_install' || modeName === 'quota_exhausted' || modeName === 'unverified' || modeName === 'unverified (rate_limited)')
        ? /^(?:probe-model|role-ready)(?:\s|$)/
        : null;
  if (!probeSub) return false;
  const nonZeroPat = alts.every(a => /^[1-9]\d*$/.test(a)) || (alts.length === 1 && alts[0] === '*' && frame.hadZeroArm);
  if (!nonZeroPat) return false;
  const exitState = analyzeProbeExitState(frame.priorCommand, probeSub, probeVars);
  if (expr === '$?' || expr === '${?}') return exitState.lastCmdIsMatchingProbe;
  const varM = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(expr);
  const varName = varM?.[1] ?? varM?.[2];
  return Boolean(varName && exitState.exitVars.has(varName));
}

function isGuardedProbeModeEcho(command: string, line: string): boolean {
  const { code: stripped, heredocs } = stripShellHeredocs(stripShellComments(command));
  const modeName = line.slice(DEFAULT_MATCHERS.codexModeSkip.length).trim();
  const positions: number[] = [];
  let pos = 0;
  while ((pos = stripped.indexOf(line, pos)) !== -1) { positions.push(pos); pos += line.length; }
  for (const hd of heredocs) {
    if (hd.body.includes(line)) positions.push(hd.headerPos);
  }
  if (!positions.length) return true;
  const probeVars = extractProbeVarNames(stripped);
  for (const idx of positions) {
    const ctx = scanShellGuardAt(stripped, idx);
    let guarded = false;
    if (ctx.prevOp === '||' && guardMatchesMode(ctx.prevPipeline, 'negative', modeName, probeVars, ctx.priorCommand)) guarded = true;
    else if (ctx.prevOp === '&&' && guardMatchesMode(ctx.prevPipeline, 'positive', modeName, probeVars, ctx.priorCommand)) guarded = true;
    if (!guarded) {
      for (let i = ctx.frames.length - 1; i >= 0; i--) {
        const frame = ctx.frames[i]!;
        if (frame.kind === 'if-then' && guardMatchesMode(frame.cond, 'positive', modeName, probeVars, frame.priorCommand)) { guarded = true; break; }
        if (frame.kind === 'if-else') {
          const lastCond = frame.conds[frame.conds.length - 1] ?? '';
          if (guardMatchesMode(lastCond, 'negative', modeName, probeVars, frame.priorCommand)) { guarded = true; break; }
        }
        if (frame.kind === 'case-arm' && caseArmMatchesMode(frame, modeName, probeVars)) { guarded = true; break; }
      }
    }
    if (!guarded) return false;
  }
  return true;
}

const FILE_EDIT_TOOLS = /^(?:Edit|Write|NotebookEdit|MultiEdit|apply_patch)$/;
const USER_STATE_DIR_BODY = '(?:\\.gstack\\/|\\.capy\\/|\\.(?:claude|codex)\\/(?!skills(?:\\/|$)))';
const NON_REPO_STATE_PATH_RE = new RegExp(`^(?:~\\/|\\/(?:home|Users)\\/[^/]+\\/|\\/root\\/)${USER_STATE_DIR_BODY}`);
const GIT_MUTATING_SUBCMDS = new Set([
  'commit', 'merge', 'rebase', 'cherry-pick', 'reset', 'revert',
  'apply', 'am', 'restore', 'rm', 'mv', 'pull', 'switch', 'clean', 'checkout',
]);
const GIT_FLAGS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
const REVIEW_LOG_CMD_TOKEN_RE = /(?:^|\/)gstack-review-log$/;
const SAFE_REDIRECT_TARGET_RE = new RegExp(`^(?:\\/dev\\/|\\/(?:tmp|var\\/tmp)\\/|\\$(?:\\{)?TMPDIR\\b|(?:~\\/|\\/(?:home|Users)\\/[^/]+\\/|\\/root\\/)${USER_STATE_DIR_BODY})`);
const PATH_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)/;
const REVIEW_LOG_COMPLETED_STATUS_RE = /^(?:clean|issues_found|passed)$/i;
const REVIEW_LOG_FAILED_STATUS_RE = /^(?:unavailable|incomplete|failed|error|skipped)$/i;
const REVIEW_LOG_COMMIT_PLACEHOLDER_RE = /^(?:commit|head|sha|<[^>]+>|tbd|todo)$/i;

function tokenizeShellCommand(seg: string): { cmd: string; args: string[] } | null {
  const words: string[] = [];
  let i = 0;
  let skipNextWord = false;
  while (i < seg.length) {
    while (i < seg.length && (seg[i] === ' ' || seg[i] === '\t' || seg[i] === '\r')) i++;
    if (i >= seg.length) break;
    const ch = seg[i]!;
    if (!words.length && (ch === '{' || ch === '(' || ch === '!')) { i++; continue; }
    // Skip unquoted redirections (e.g. >/dev/null, 2>&1, > /tmp/out, &>/dev/null)
    const redirM = /^(?:\d*(?:>>?|<>|<&|>&|<)|&>>?)/.exec(seg.slice(i));
    if (redirM) {
      i += redirM[0].length;
      if (i < seg.length && !/[ \t\r]/.test(seg[i]!)) {
        let rq: "'" | '"' | null = null;
        while (i < seg.length) {
          const c = seg[i]!;
          if (rq === "'") { if (c === "'") rq = null; i++; continue; }
          if (rq === '"') { if (c === '\\' && i + 1 < seg.length) { i += 2; continue; } if (c === '"') rq = null; i++; continue; }
          if (c === '\\' && i + 1 < seg.length) { i += 2; continue; }
          if (c === "'" || c === '"') { rq = c; i++; continue; }
          if (/[ \t\r<>]/.test(c)) break;
          i++;
        }
      } else {
        skipNextWord = true;
      }
      continue;
    }
    let word = '';
    let hadQuote = false;
    let quote: "'" | '"' | null = null;
    while (i < seg.length) {
      const c = seg[i]!;
      if (quote === "'") { if (c === "'") quote = null; else word += c; i++; continue; }
      if (quote === '"') {
        if (c === '\\' && i + 1 < seg.length) {
          const next = seg[i + 1]!;
          word += (next === '"' || next === '\\' || next === '$' || next === '`') ? next : '\\' + next;
          i += 2; continue;
        }
        if (c === '"') quote = null; else word += c;
        i++; continue;
      }
      if (c === '\\' && i + 1 < seg.length) { word += seg[i + 1]!; i += 2; continue; }
      if (c === "'" || c === '"') { quote = c; hadQuote = true; i++; continue; }
      if (/[ \t\r<>]/.test(c)) break;
      word += c;
      i++;
    }
    if (skipNextWord) { skipNextWord = false; continue; }
    if (!words.length && !hadQuote && /^(?:then|do|else)$/.test(word)) continue;
    if (!words.length && !hadQuote && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
    if (word || hadQuote) words.push(word);
  }
  if (!words.length) return null;
  return { cmd: words[0]!, args: words.slice(1) };
}

function segmentMutatesGitRepo(seg: string): boolean {
  const parsed = tokenizeShellCommand(seg);
  if (!parsed || !/(?:^|\/)git$/.test(parsed.cmd)) return false;
  let i = 0;
  while (i < parsed.args.length) {
    const a = parsed.args[i]!;
    if (GIT_FLAGS_WITH_VALUE.has(a)) { i += 2; continue; }
    if (a.startsWith('-')) { i++; continue; }
    break;
  }
  const sub = parsed.args[i];
  if (!sub) return false;
  if (sub === 'stash') {
    const next = parsed.args[i + 1];
    return next !== 'list' && next !== 'show';
  }
  if (sub === 'checkout') {
    const next = parsed.args[i + 1];
    return next !== '-h' && next !== '--help';
  }
  return GIT_MUTATING_SUBCMDS.has(sub);
}

function isReviewReportItem(item: ContractItem): boolean {
  return item.id === 'review-report' || /^pre-landing review$/i.test(item.heading ?? '');
}

function parseJsonObjectLoose(raw: string): Record<string, unknown> | null {
  const start = raw.indexOf('{');
  if (start < 0) return null;
  const balanced = extractBalancedJsonObject(raw, start);
  if (balanced) {
    try { const parsed = JSON.parse(balanced); if (isObject(parsed)) return parsed; } catch { /* try unescaped */ }
  }
  if (raw.includes('\\"')) {
    const unescaped = raw.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    const uStart = unescaped.indexOf('{');
    if (uStart >= 0) {
      const uBal = extractBalancedJsonObject(unescaped, uStart);
      if (uBal) {
        try { const parsed = JSON.parse(uBal); if (isObject(parsed)) return parsed; } catch { /* malformed */ }
      }
    }
  }
  return null;
}

function extractReviewLogJson(seg: string, fullCommand: string): Record<string, unknown> | null {
  const parsedCmd = tokenizeShellCommand(seg);
  if (parsedCmd && REVIEW_LOG_CMD_TOKEN_RE.test(parsedCmd.cmd)) {
    if (parsedCmd.args.some(a => a === '--start' || a === '--check-shared-libs')) return null;
    for (let i = 0; i < parsedCmd.args.length; i++) {
      if (parsedCmd.args[i] === '--finish' && parsedCmd.args[i + 1] === 'REVIEW_START') return null;
      if (parsedCmd.args[i] === '--finish=REVIEW_START') return null;
    }
    for (const arg of parsedCmd.args) {
      if (arg.startsWith('{')) {
        const direct = parseJsonObjectLoose(arg);
        if (direct) return direct;
      }
    }
  } else {
    if (/--(?:start|check-shared-libs)(?:\s|$)/.test(seg)) return null;
    if (/--finish\s+["']?REVIEW_START["']?(?:\s|$)/.test(seg)) return null;
  }
  const binMatch = REVIEW_LOG_SEG_RE.exec(seg);
  if (!binMatch) return null;
  const afterBin = seg.slice(binMatch.index + binMatch[0].length);
  const direct = parseJsonObjectLoose(afterBin);
  if (direct) return direct;
  const varRef = /^\s*["']?\$(?:\{)?([A-Za-z_][A-Za-z0-9_]*)(?:\})?["']?/.exec(afterBin);
  if (varRef?.[1]) {
    const assignRe = new RegExp('(?:^|[\\s;(&|\\n])' + escapeRe(varRef[1]) + "=(?:'([^']*)'|\"((?:\\\\.|[^\"\\\\])*)\")", 'g');
    const matches = [...fullCommand.matchAll(assignRe)];
    const val = matches.length ? (matches[matches.length - 1]![1] ?? matches[matches.length - 1]![2] ?? '') : '';
    if (val) return parseJsonObjectLoose(val);
  }
  return null;
}

function toolUseEditsRepoFile(e: ToolUse): boolean {
  if (!FILE_EDIT_TOOLS.test(e.name)) return false;
  const candidates = [e.input.file_path, e.input.path, e.input.notebook_path].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  if (!candidates.length) return true;
  return candidates.some(p => {
    const t = p.trim();
    return PATH_TRAVERSAL_RE.test(t) || !NON_REPO_STATE_PATH_RE.test(t);
  });
}

function stripQuotedShellSpans(s: string): string {
  let out = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (escaped) { escaped = false; out += ' '; continue; }
    if (quote === "'") { if (ch === "'") quote = null; out += ' '; continue; }
    if (quote === '"') { if (ch === '\\') escaped = true; else if (ch === '"') quote = null; out += ' '; continue; }
    if (ch === '\\') { escaped = true; out += ' '; continue; }
    if (ch === "'" || ch === '"') { quote = ch; out += ' '; continue; }
    out += ch;
  }
  return out;
}

function extractSafeTempVars(stripped: string): Set<string> {
  const vars = new Set<string>();
  const re = /(?:^|[\s;(&|\n])(?:(?:local|export)\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|(\$\([^)]*\)|`[^`]*`|[^\s;|&)\n]*))/g;
  for (const m of stripped.matchAll(re)) {
    const name = m[1];
    const val = (m[2] ?? m[3] ?? m[4] ?? '').trim();
    if (!name) continue;
    if (/^(?:\$\(\s*mktemp\b|`\s*mktemp\b)/.test(val) || SAFE_REDIRECT_TARGET_RE.test(val)) vars.add(name);
    else vars.delete(name);
  }
  return vars;
}

function isSafeBashTarget(target: string, safeVars: Set<string>): boolean {
  const clean = target.replace(/^["']|["']$/g, '').trim();
  if (!clean) return true;
  if (PATH_TRAVERSAL_RE.test(clean)) return false;
  if (SAFE_REDIRECT_TARGET_RE.test(clean)) return true;
  const vm = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(?:\/|$)/.exec(clean);
  const vName = vm?.[1] ?? vm?.[2];
  return Boolean(vName && safeVars.has(vName));
}

function extractUnquotedRedirectTargets(seg: string): string[] {
  const targets: string[] = [];
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let inArith = 0;
  let inDoubleBracket = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (escaped) { escaped = false; continue; }
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') { if (ch === '\\') escaped = true; else if (ch === '"') quote = null; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(' && seg[i + 1] === '(') { inArith++; i++; continue; }
    if (inArith > 0 && ch === ')' && seg[i + 1] === ')') { inArith--; i++; continue; }
    if (!inDoubleBracket && ch === '[' && seg[i + 1] === '[' && (i === 0 || /[\s;(]/.test(seg[i - 1]!))) { inDoubleBracket = true; i++; continue; }
    if (inDoubleBracket && ch === ']' && seg[i + 1] === ']') { inDoubleBracket = false; i++; continue; }
    if (inArith > 0 || inDoubleBracket) continue;
    if (ch !== '>') continue;
    let j = i + 1;
    if (seg[j] === '&') {
      // fd dup/close (>&2, >&-) is not a file write; &> is handled when & precedes >
      if (seg[j + 1] === '-' || /[0-9]/.test(seg[j + 1] ?? '')) { i = j + 1; continue; }
    }
    if (seg[j] === '>' || seg[j] === '|') j++;
    while (j < seg.length && (seg[j] === ' ' || seg[j] === '\t')) j++;
    let tok = '';
    let tq: "'" | '"' | null = null;
    while (j < seg.length) {
      const c = seg[j]!;
      if (tq === "'") { if (c === "'") tq = null; else tok += c; j++; continue; }
      if (tq === '"') { if (c === '\\' && j + 1 < seg.length) { tok += seg[j + 1]!; j += 2; continue; } if (c === '"') tq = null; else tok += c; j++; continue; }
      if (c === "'" || c === '"') { tq = c; j++; continue; }
      if (/[\s;|&()<>]/.test(c)) break;
      tok += c;
      j++;
    }
    if (tok) targets.push(tok);
    i = j - 1;
  }
  return targets;
}

function collectFileOpOperands(args: string[], optsWithVal: Set<string>): { operands: string[]; targetDir: string | null } {
  const operands: string[] = [];
  let targetDir: string | null = null;
  let endOpts = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!endOpts && a === '--') { endOpts = true; continue; }
    if (!endOpts && a.startsWith('--target-directory=')) { targetDir = a.slice('--target-directory='.length); continue; }
    if (!endOpts && (a === '-t' || a === '--target-directory')) { targetDir = args[i + 1] ?? ''; i++; continue; }
    if (!endOpts && optsWithVal.has(a)) { i++; continue; }
    if (!endOpts && a.startsWith('-') && a.length > 1) continue;
    operands.push(a);
  }
  return { operands, targetDir };
}

function segmentEditsRepoViaBash(rawSeg: string, vars: Set<string>): boolean {
  const seg = rawSeg.trim();
  if (!seg) return false;
  const unquoted = stripQuotedShellSpans(seg);
  if (segmentInvokesCommand(unquoted, /(?:^|\/)sed$/, /(?:^|\s)(?:-[^\s]*i|--in-place)(?:\s|$)/)) return true;
  if (segmentInvokesCommand(unquoted, /(?:^|\/)perl$/, /(?:^|\s)-[^\s]*i(?:\s|$)/)) return true;
  if (segmentInvokesCommand(unquoted, /(?:^|\/)(?:patch|apply_patch)$/)) return true;
  const parsed = tokenizeShellCommand(seg);
  if (parsed) {
    if (/(?:^|\/)tee$/.test(parsed.cmd)) {
      const { operands } = collectFileOpOperands(parsed.args, new Set());
      if (operands.some(a => !isSafeBashTarget(a, vars))) return true;
    } else if (/(?:^|\/)rm$/.test(parsed.cmd)) {
      const { operands } = collectFileOpOperands(parsed.args, new Set());
      if (operands.some(a => !isSafeBashTarget(a, vars))) return true;
    } else if (/(?:^|\/)mv$/.test(parsed.cmd)) {
      const { operands, targetDir } = collectFileOpOperands(parsed.args, new Set(['-S', '--suffix']));
      if (targetDir !== null && !isSafeBashTarget(targetDir, vars)) return true;
      if (operands.some(a => !isSafeBashTarget(a, vars))) return true;
    } else if (/(?:^|\/)cp$/.test(parsed.cmd)) {
      const { operands, targetDir } = collectFileOpOperands(parsed.args, new Set(['-S', '--suffix']));
      if (targetDir !== null) {
        if (!isSafeBashTarget(targetDir, vars)) return true;
      } else if (operands.length >= 2 && !isSafeBashTarget(operands[operands.length - 1]!, vars)) {
        return true;
      }
    }
  }
  return extractUnquotedRedirectTargets(seg).some(t => !isSafeBashTarget(t, vars));
}

const REVIEW_LOG_BENIGN_LINE_RE = /^\s*review-log:\s*(?:sync skipped\b|settled budget reservations\b|budget reservation not settled\b)/i;
const REVIEW_LOG_FAILURE_LINE_RE = new RegExp(
  [
    '^\\s*(?:Usage:\\s+gstack-review-log\\b|Exit codes:\\s+0\\b|(?:\\S*\\/)?gstack-review-log:|review-log:)',
    '\\b(?:REVIEW_STATUS_MISMATCH|BUDGET_CHECK_SKIPPED|ARTIFACT_MISSING|ARTIFACT_MALFORMED_JSONL|Git snapshot inspection failed|cannot capture a diff review without a working-tree fingerprint)\\b',
    '(?:^|:\\s*)(?:command not found|No such file or directory|Permission denied|Is a directory|Not a directory|cannot execute|Exec format error|syntax error|unexpected EOF|bad substitution|unbound variable)\\b',
    '^\\s*(?:(?:\\/\\S*\\/)?(?:ba|da|z|k)?sh:\\s+line\\s+\\d+:|(?:Syntax|Type|Reference|Range|URI|Eval)Error:|Error:|error:|at\\s+\\S+\\s+\\([^)]+:\\d+:\\d+\\))',
    '\\b(?:ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|ENOSPC|EROFS)\\b',
  ].join('|'),
  'i',
);

function hasReviewLogFailureOutput(output: string): boolean {
  for (const line of stripDiffLines(output).split('\n')) {
    if (!line.trim() || REVIEW_LOG_BENIGN_LINE_RE.test(line)) continue;
    if (REVIEW_LOG_FAILURE_LINE_RE.test(line)) return true;
  }
  return false;
}

interface ShellFdVisibility {
  stdoutHidden: boolean;
  stderrHidden: boolean;
  stdinRedirected?: boolean;
}

function scanRedirectionVisibility(seg: string, initial?: ShellFdVisibility): { stdoutHidden: boolean; stderrHidden: boolean; stdinRedirected: boolean } {
  let stdoutHidden = initial?.stdoutHidden ?? false;
  let stderrHidden = initial?.stderrHidden ?? false;
  let stdinRedirected = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let inArith = 0;
  let inDoubleBracket = false;
  const applyDupOrClose = (fd: number, target: string) => {
    if (fd === 0) { stdinRedirected = true; return; }
    if (target === '-') {
      if (fd === 1) stdoutHidden = true;
      else if (fd === 2) stderrHidden = true;
    } else if (fd === 2 && target === '1') {
      stderrHidden = stdoutHidden;
    } else if (fd === 1 && target === '2') {
      stdoutHidden = stderrHidden;
    } else if ((fd === 1 && target === '1') || (fd === 2 && target === '2')) {
      // no-op self-dup
    } else {
      if (fd === 1) stdoutHidden = true;
      else if (fd === 2) stderrHidden = true;
    }
  };
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (escaped) { escaped = false; continue; }
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') { if (ch === '\\') escaped = true; else if (ch === '"') quote = null; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(' && seg[i + 1] === '(') { inArith++; i++; continue; }
    if (inArith > 0 && ch === ')' && seg[i + 1] === ')') { inArith--; i++; continue; }
    if (!inDoubleBracket && ch === '[' && seg[i + 1] === '[' && /\s/.test(seg[i + 2] ?? '') && /^(?:(?:if|elif|then|do|else|while|until|!)\s+)*$/.test(seg.slice(0, i).trimStart())) {
      inDoubleBracket = true;
      i++;
      continue;
    }
    if (inDoubleBracket && ch === ']' && seg[i + 1] === ']') { inDoubleBracket = false; i++; continue; }
    if (inArith > 0 || inDoubleBracket) continue;
    const m = /^(&>>?|([0-9]*)>&\s*([0-9-]+)(?=$|[\s;|&()<>])|([0-9]*)<&\s*([0-9-]+)(?=$|[\s;|&()<>])|>&|([0-9]*)<<<|([0-9]*)<<-?|([0-9]*)<>|([0-9]*)>\||([0-9]*)>>?|([0-9]*)<)/.exec(seg.slice(i));
    if (!m) continue;
    const rawFd = m[2] ?? m[4] ?? m[6] ?? m[7] ?? m[8] ?? m[9] ?? m[10] ?? m[11] ?? '';
    if (rawFd.length > 0 && i > 0 && !/[\s;|&()<>]/.test(seg[i - 1]!)) continue;
    if (m[2] !== undefined && m[3] !== undefined) {
      applyDupOrClose(m[2] === '' ? 1 : Number(m[2]), m[3]);
      i += m[0].length - 1;
      continue;
    }
    if (m[4] !== undefined && m[5] !== undefined) {
      applyDupOrClose(m[4] === '' ? 0 : Number(m[4]), m[5]);
      i += m[0].length - 1;
      continue;
    }
    const isInputOnly = m[6] !== undefined || m[7] !== undefined || m[11] !== undefined;
    const isReadWrite = m[8] !== undefined;
    const isBoth = !isInputOnly && !isReadWrite && (m[1]!.startsWith('&>') || m[1] === '>&');
    const fd = rawFd === '' ? (isInputOnly || isReadWrite ? 0 : 1) : Number(rawFd);
    let j = i + m[0].length;
    while (j < seg.length && (seg[j] === ' ' || seg[j] === '\t')) j++;
    let tok = '';
    let tq: "'" | '"' | null = null;
    while (j < seg.length) {
      const c = seg[j]!;
      if (tq === "'") { if (c === "'") tq = null; else tok += c; j++; continue; }
      if (tq === '"') { if (c === '\\' && j + 1 < seg.length) { tok += seg[j + 1]!; j += 2; continue; } if (c === '"') tq = null; else tok += c; j++; continue; }
      if (c === "'" || c === '"') { tq = c; j++; continue; }
      if (/[\s;|&()<>]/.test(c)) break;
      tok += c;
      j++;
    }
    if (isInputOnly) {
      if (fd === 0) stdinRedirected = true;
      else if (fd === 1) stdoutHidden = true;
      else if (fd === 2) stderrHidden = true;
    } else {
      if (isReadWrite && fd === 0) stdinRedirected = true;
      const hidden: boolean = tok === '/dev/stdout' ? stdoutHidden : tok === '/dev/stderr' ? stderrHidden : true;
      if (isBoth) { stdoutHidden = hidden; stderrHidden = hidden; }
      else if (fd === 1) stdoutHidden = hidden;
      else if (fd === 2) stderrHidden = hidden;
    }
    i = j - 1;
  }
  return { stdoutHidden, stderrHidden, stdinRedirected };
}

function isBenignOutputFilterSegment(segText: string, safeVars: Set<string>, execVis?: ShellFdVisibility): boolean {
  const vis = scanRedirectionVisibility(segText, execVis);
  if (vis.stdoutHidden || vis.stdinRedirected) return false;
  const parsed = tokenizeShellCommand(segText);
  if (!parsed) return false;
  const isTail = /(?:^|\/)tail$/.test(parsed.cmd);
  const isHead = /(?:^|\/)head$/.test(parsed.cmd);
  if (isTail || isHead) {
    let endOpts = false;
    for (let i = 0; i < parsed.args.length; i++) {
      const a = parsed.args[i]!;
      if (!endOpts && a === '--') { endOpts = true; continue; }
      if (!endOpts && a.startsWith('-') && a.length > 1) {
        if (a === '-q' || a === '--quiet' || a === '--silent' || a === '-v' || a === '--verbose') continue;
        let countVal: string | null = null;
        if (a === '-n' || a === '--lines') {
          countVal = parsed.args[++i] ?? '';
        } else if (/^-n.+$/.test(a)) {
          countVal = a.slice(2);
        } else if (a.startsWith('--lines=')) {
          countVal = a.slice('--lines='.length);
        } else if (/^-(\d+)$/.test(a)) {
          countVal = a.slice(1);
        } else {
          return false;
        }
        const cm = /^([+-]?)(\d+)$/.exec(countVal);
        if (!cm) return false;
        const sign = cm[1]!;
        const n = Number(cm[2]!);
        if (isTail) {
          if (sign === '+' ? n >= 2 : n < 2) return false;
        } else {
          if (sign === '-' || n < 2) return false;
        }
        continue;
      }
      if (a !== '-') return false;
    }
    return true;
  }
  if (/(?:^|\/)cat$/.test(parsed.cmd)) {
    let endOpts = false;
    for (const a of parsed.args) {
      if (!endOpts && a === '--') { endOpts = true; continue; }
      if (!endOpts && a === '-u') continue;
      if (a !== '-') return false;
    }
    return true;
  }
  if (/(?:^|\/)tee$/.test(parsed.cmd)) {
    const { operands } = collectFileOpOperands(parsed.args, new Set());
    return operands.every(op => isSafeBashTarget(op, safeVars));
  }
  return false;
}

function hasExpandableStatusRef(segText: string, statusVar?: string): boolean {
  const needle = statusVar
    ? new RegExp('\\$(?:\\{' + escapeRe(statusVar) + '\\}|' + escapeRe(statusVar) + '(?![A-Za-z0-9_]))')
    : /\$(?:\{\?\}|\?)/;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let unsingle = '';
  for (let i = 0; i < segText.length; i++) {
    const ch = segText[i]!;
    if (escaped) { escaped = false; unsingle += ' '; continue; }
    if (quote === "'") { if (ch === "'") quote = null; unsingle += ' '; continue; }
    if (quote === '"') { if (ch === '\\') { escaped = true; unsingle += ' '; continue; } if (ch === '"') quote = null; unsingle += ch; continue; }
    if (ch === '\\') { escaped = true; unsingle += ' '; continue; }
    if (ch === "'" || ch === '"') { quote = ch; unsingle += ch; continue; }
    unsingle += ch;
  }
  return needle.test(unsingle);
}

function extractAssignedExitStatusVar(segText: string): string | null {
  const m = /^(?:(?:local|export)\s+)?([A-Za-z_][A-Za-z0-9_]*)=([^\s;|&)\n]+)$/.exec(segText.trim());
  return m?.[1] && isExitStatusRhs(m[2]!) ? m[1] : null;
}

interface StatusPrintPattern {
  prefix: string;
  suffix: string;
  tokenMode: boolean;
}

type StatusPrintLookup =
  | { kind: 'none' }
  | { kind: 'pattern'; pattern: StatusPrintPattern }
  | { kind: 'invalid' };

const SHELL_EXIT_OR_RETURN_RE = /(?:^|[\s;(&|\n])(?:exit|return)(?=$|[\s;)\n&|])/;

function hasLeadingCompoundOrControl(segText: string): boolean {
  const s = segText.trimStart();
  return /^[{(]/.test(s) ||
    /^(?:if|elif|while|until|for|select|case|function|coproc)(?:\s|$)/.test(s) ||
    /^[^\s;|&()<>]+\s*\(\s*\)/.test(s);
}

function segmentMutatesShellVar(segText: string, varName: string): boolean {
  const s = stripLeadingShellKeyword(segText).trim();
  const ev = escapeRe(varName);
  if (new RegExp('(?:^|[\\s;({&|])(?:(?:local|export|readonly|declare|typeset)\\s+(?:-[A-Za-z]+\\s+)*)?' + ev + '(?:\\[[^\\]]*\\])?\\+?=').test(s)) return true;
  if (new RegExp('\\(\\([^)]*\\b' + ev + '\\b').test(s)) return true;
  const parsed = tokenizeShellCommand(s);
  if (!parsed) return false;
  if (/(?:^|\/)eval$/.test(parsed.cmd)) return true;
  if (/(?:^|\/)(?:unset|read)$/.test(parsed.cmd) && parsed.args.some(a => a === varName)) return true;
  if (/(?:^|\/)printf$/.test(parsed.cmd)) {
    for (let i = 0; i < parsed.args.length; i++) {
      const a = parsed.args[i]!;
      if (a === '-v' && parsed.args[i + 1] === varName) return true;
      if (a === `-v${varName}`) return true;
    }
  }
  return false;
}

function isInsideCompoundShellScope(stripped: string, targetIdx: number): boolean {
  const stack: Array<'if' | 'case' | 'loop' | 'brace' | 'param' | 'subshell' | 'cmdsub'> = [];
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let inBacktick = false;
  let inArith = 0;
  let inDoubleBracket = false;
  let inCoproc = false;
  let atCmdBoundary = true;
  let word = '';
  const flushWord = () => {
    if (!word) return;
    const w = word;
    word = '';
    if (!atCmdBoundary) return;
    if (w === 'if') { stack.push('if'); atCmdBoundary = true; }
    else if (w === 'fi') { if (stack[stack.length - 1] === 'if') stack.pop(); atCmdBoundary = true; }
    else if (w === 'case') { stack.push('case'); atCmdBoundary = false; }
    else if (w === 'esac') { if (stack[stack.length - 1] === 'case') stack.pop(); atCmdBoundary = true; }
    else if (w === 'while' || w === 'until' || w === 'for' || w === 'select') { stack.push('loop'); atCmdBoundary = true; }
    else if (w === 'done') { if (stack[stack.length - 1] === 'loop') stack.pop(); atCmdBoundary = true; }
    else if (w === 'coproc') { inCoproc = true; atCmdBoundary = true; }
    else if (w === 'then' || w === 'else' || w === 'elif' || w === 'do' || w === '!' || w === 'time') { atCmdBoundary = true; }
    else { atCmdBoundary = false; }
  };
  const limit = Math.min(targetIdx, stripped.length);
  for (let i = 0; i < limit; i++) {
    const ch = stripped[i]!;
    if (escaped) { escaped = false; continue; }
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') {
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '`') { inBacktick = !inBacktick; continue; }
      if (ch === '$' && stripped[i + 1] === '(' && stripped[i + 2] !== '(') { stack.push('cmdsub'); i++; continue; }
      if (ch === ')' && stack[stack.length - 1] === 'cmdsub') { stack.pop(); continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === '`') { flushWord(); inBacktick = !inBacktick; atCmdBoundary = inBacktick; continue; }
    if (ch === "'" || ch === '"') { flushWord(); quote = ch; atCmdBoundary = false; continue; }
    if (inDoubleBracket) {
      if (ch === ']' && stripped[i + 1] === ']') { inDoubleBracket = false; atCmdBoundary = false; i++; }
      else if (ch === ';' || ch === '\n') { inDoubleBracket = false; atCmdBoundary = true; }
      continue;
    }
    if (ch === '$' && stripped[i + 1] === '{') { flushWord(); stack.push('param'); i++; continue; }
    if (ch === '$' && stripped[i + 1] === '(') {
      flushWord();
      if (stripped[i + 2] === '(') { inArith++; i += 2; }
      else { stack.push('cmdsub'); atCmdBoundary = true; i++; }
      continue;
    }
    if ((ch === '<' || ch === '>') && stripped[i + 1] === '(') { flushWord(); stack.push('cmdsub'); atCmdBoundary = true; i++; continue; }
    if (ch === '(' && stripped[i + 1] === '(') { flushWord(); inArith++; i++; continue; }
    if (inArith > 0 && ch === ')' && stripped[i + 1] === ')') { inArith--; i++; continue; }
    if (inArith > 0) continue;
    if (atCmdBoundary && !word && ch === '[' && stripped[i + 1] === '[' && /[\s\n]/.test(stripped[i + 2] ?? '')) {
      inDoubleBracket = true;
      i++;
      continue;
    }
    if (/[A-Za-z0-9_-]/.test(ch)) { word += ch; continue; }
    flushWord();
    if (ch === '{' && atCmdBoundary && (i + 1 >= stripped.length || /[\s\n;{(]/.test(stripped[i + 1]!))) {
      stack.push('brace');
      atCmdBoundary = true;
      continue;
    }
    if (ch === '}') {
      if (stack[stack.length - 1] === 'param') { stack.pop(); continue; }
      if (atCmdBoundary && stack[stack.length - 1] === 'brace' && (i + 1 >= stripped.length || /[\s\n;|&)}]/.test(stripped[i + 1]!))) {
        stack.pop();
        atCmdBoundary = true;
        continue;
      }
    }
    if (ch === '(') { stack.push('subshell'); atCmdBoundary = true; continue; }
    if (ch === ')' && (stack[stack.length - 1] === 'subshell' || stack[stack.length - 1] === 'cmdsub')) { stack.pop(); atCmdBoundary = true; continue; }
    if (ch === ';' || ch === '\n' || ch === '|' || ch === '&') {
      if (ch === ';' || ch === '\n' || (ch === '&' && stripped[i + 1] === '&') || (ch === '|' && stripped[i + 1] === '|')) inCoproc = false;
      atCmdBoundary = true;
    } else if (!/\s/.test(ch)) {
      atCmdBoundary = false;
    }
  }
  flushWord();
  return inBacktick || inCoproc || stack.some(k => k !== 'param');
}

function unwrapShellBuiltinCommand(rawSeg: string): { cmd: string; args: string[] } | null {
  let s = rawSeg.trimStart();
  while (/^(?:if|elif|then|do|else|while|until|time|!|[{(])(?:\s|$)/.test(s)) {
    s = s.replace(/^(?:if|elif|then|do|else|while|until|time|!|[{(])\s*/, '');
  }
  const parsed = tokenizeShellCommand(s);
  if (!parsed) return null;
  let cmd = parsed.cmd;
  let idx = 0;
  while (cmd === 'command' || cmd === 'builtin') {
    while (idx < parsed.args.length && parsed.args[idx]!.startsWith('-') && parsed.args[idx] !== '--') idx++;
    if (parsed.args[idx] === '--') idx++;
    const next = parsed.args[idx++];
    if (!next) return null;
    cmd = next;
  }
  return { cmd, args: parsed.args.slice(idx) };
}

function segmentInvokesExec(rawSeg: string): boolean {
  const unwrapped = unwrapShellBuiltinCommand(rawSeg);
  return unwrapped?.cmd === 'exec';
}

function priorExecVisibility(stripped: string, spans: ShellSegmentWithOp[], segIdx: number): ShellFdVisibility {
  let vis: ShellFdVisibility = { stdoutHidden: false, stderrHidden: false };
  for (let i = 0; i < segIdx; i++) {
    const s = spans[i]!;
    if (!segmentInvokesExec(s.text)) continue;
    const next = scanRedirectionVisibility(s.text, vis);
    const unconditional = (s.prevOp === 'start' || s.prevOp === ';' || s.prevOp === '\n') && isTopLevelUnpipedSegment(stripped, s);
    if (unconditional) {
      vis = { stdoutHidden: next.stdoutHidden, stderrHidden: next.stderrHidden };
    } else {
      vis = { stdoutHidden: vis.stdoutHidden || next.stdoutHidden, stderrHidden: vis.stderrHidden || next.stderrHidden };
    }
  }
  return vis;
}

function isTopLevelUnpipedSegment(stripped: string, seg: ShellSegmentWithOp): boolean {
  if (seg.prevOp === '|' || seg.nextPipe || hasLeadingCompoundOrControl(seg.text)) return false;
  if (isNegatedPipeline(stripLeadingShellKeyword(seg.text))) return false;
  if (/(?<![&<>])&(?![&>])/.test(stripQuotedShellSpans(seg.text))) return false;
  if (scanShellGuardAt(stripped, seg.start).frames.length > 0) return false;
  if (isInsideCompoundShellScope(stripped, seg.start)) return false;
  return true;
}

function topLevelErrexitState(stripped: string, spans: ShellSegmentWithOp[], segIdx: number): 'on' | 'off' | 'unset' {
  let state: 'on' | 'off' | 'unset' = 'unset';
  for (let i = 0; i < segIdx; i++) {
    const s = spans[i]!;
    const unwrapped = unwrapShellBuiltinCommand(s.text);
    if (!unwrapped) continue;
    const unconditionalTop = (s.prevOp === 'start' || s.prevOp === ';' || s.prevOp === '\n') && isTopLevelUnpipedSegment(stripped, s);
    if (unwrapped.cmd === 'set') {
      for (let j = 0; j < unwrapped.args.length; j++) {
        const a = unwrapped.args[j]!;
        if (a === '--') break;
        if (a === '-o' && unwrapped.args[j + 1] === 'errexit') { if (unconditionalTop) state = 'on'; j++; }
        else if (a === '+o' && unwrapped.args[j + 1] === 'errexit') { state = 'off'; j++; }
        else if (/^-[A-Za-z]*e[A-Za-z]*$/.test(a)) { if (unconditionalTop) state = 'on'; }
        else if (/^\+[A-Za-z]*e[A-Za-z]*$/.test(a)) { state = 'off'; }
      }
    } else if (unwrapped.cmd === 'shopt') {
      let hasUnset = false;
      let hasOptFlag = false;
      let hasErrexit = false;
      for (const a of unwrapped.args) {
        if (a === '--') continue;
        if (a.startsWith('-') && !a.startsWith('--')) {
          if (a.includes('u')) hasUnset = true;
          if (a.includes('o')) hasOptFlag = true;
        } else if (a === 'errexit') {
          hasErrexit = true;
        }
      }
      if (hasUnset && hasOptFlag && hasErrexit) state = 'off';
    }
  }
  return state;
}

function parseStatusPrintPattern(segText: string, statusVar?: string, execVis?: ShellFdVisibility): StatusPrintPattern | null {
  if (scanRedirectionVisibility(segText, execVis).stdoutHidden) return null;
  if (!hasExpandableStatusRef(segText, statusVar)) return null;
  const parsed = tokenizeShellCommand(segText);
  if (!parsed) return null;
  const tokRe = statusVar
    ? new RegExp('\\$(?:\\{' + escapeRe(statusVar) + '\\}|' + escapeRe(statusVar) + '(?![A-Za-z0-9_]))', 'g')
    : /\$(?:\{\?\}|\?)/g;
  if (/(?:^|\/)echo$/.test(parsed.cmd)) {
    let i = 0;
    while (i < parsed.args.length && /^-[neE]+$/.test(parsed.args[i]!)) i++;
    const template = parsed.args.slice(i).join(' ');
    const matches = [...template.matchAll(tokRe)];
    if (matches.length !== 1) return null;
    const m = matches[0]!;
    const prefix = template.slice(0, m.index!);
    const suffix = template.slice(m.index! + m[0].length);
    if (!/[$`]/.test(prefix) && !/[$`]/.test(suffix)) return { prefix, suffix, tokenMode: false };
    const wsBefore = prefix.search(/\S+$/);
    const tokPrefix = wsBefore >= 0 ? prefix.slice(wsBefore) : '';
    const wsAfter = suffix.search(/\s/);
    const tokSuffix = wsAfter >= 0 ? suffix.slice(0, wsAfter) : suffix;
    if (tokPrefix.length > 0 && !/[$`]/.test(tokPrefix) && !/[$`]/.test(tokSuffix)) {
      return { prefix: tokPrefix, suffix: tokSuffix, tokenMode: true };
    }
    return null;
  }
  if (/(?:^|\/)printf$/.test(parsed.cmd)) {
    const args = parsed.args[0] === '--' ? parsed.args.slice(1) : parsed.args;
    if (args.length !== 2) return null;
    const [fmtRaw, valArg] = args as [string, string];
    const singleTok = statusVar
      ? new RegExp('^\\$(?:\\{' + escapeRe(statusVar) + '\\}|' + escapeRe(statusVar) + ')$')
      : /^\$(?:\{\?\}|\?)$/;
    if (!singleTok.test(valArg)) return null;
    const fmt = fmtRaw.replace(/\\n$/, '');
    const specs = [...fmt.matchAll(/%[sd]/g)];
    if (specs.length !== 1) return null;
    const s = specs[0]!;
    const prefix = fmt.slice(0, s.index!);
    const suffix = fmt.slice(s.index! + s[0].length);
    if (/[%$`]/.test(prefix) || /[%$`]/.test(suffix)) return null;
    return { prefix, suffix, tokenMode: false };
  }
  return null;
}

function countLiteralZeroStatusPrints(segText: string, pattern: StatusPrintPattern, execVis?: ShellFdVisibility): number {
  if (scanRedirectionVisibility(segText, execVis).stdoutHidden) return 0;
  const parsed = tokenizeShellCommand(segText);
  if (!parsed) return 0;
  let rendered: string | null = null;
  if (/(?:^|\/)echo$/.test(parsed.cmd)) {
    let i = 0;
    while (i < parsed.args.length && /^-[neE]+$/.test(parsed.args[i]!)) i++;
    rendered = parsed.args.slice(i).join(' ');
  } else if (/(?:^|\/)printf$/.test(parsed.cmd)) {
    const args = parsed.args[0] === '--' ? parsed.args.slice(1) : parsed.args;
    if (args.length === 1) rendered = args[0]!.replace(/\\n/g, '\n');
    else if (args.length >= 2) {
      let argIdx = 1;
      rendered = args[0]!.replace(/%[sd]/g, () => args[argIdx++] ?? '').replace(/\\n/g, '\n');
    }
  }
  if (!rendered) return 0;
  const zeroRe = pattern.tokenMode
    ? new RegExp('(?:^|\\s)' + escapeRe(pattern.prefix) + '0+' + escapeRe(pattern.suffix) + '(?=$|\\s)', 'g')
    : new RegExp('^\\s*' + escapeRe(pattern.prefix) + '0+' + escapeRe(pattern.suffix) + '\\s*$');
  let count = 0;
  for (const line of rendered.split('\n')) {
    if (pattern.tokenMode) count += [...line.matchAll(zeroRe)].length;
    else if (zeroRe.test(line)) count++;
  }
  return count;
}

function findImmediateStatusPrint(
  stripped: string,
  spans: ShellSegmentWithOp[],
  afterIdx: number,
): StatusPrintLookup {
  const next = spans[afterIdx + 1];
  if (!next || (next.prevOp !== ';' && next.prevOp !== '\n')) return { kind: 'none' };
  const statusVar = extractAssignedExitStatusVar(next.text);
  if (statusVar) {
    if (!isTopLevelUnpipedSegment(stripped, next)) return { kind: 'invalid' };
    for (let k = afterIdx + 2; k < spans.length; k++) {
      const s = spans[k]!;
      if (SHELL_EXIT_OR_RETURN_RE.test(stripQuotedShellSpans(s.text))) return { kind: 'invalid' };
      if (segmentMutatesShellVar(s.text, statusVar)) return { kind: 'invalid' };
      if (!hasExpandableStatusRef(s.text, statusVar)) continue;
      if ((s.prevOp !== ';' && s.prevOp !== '\n') || !isTopLevelUnpipedSegment(stripped, s)) return { kind: 'invalid' };
      const p = parseStatusPrintPattern(s.text, statusVar, priorExecVisibility(stripped, spans, k));
      return p ? { kind: 'pattern', pattern: p } : { kind: 'invalid' };
    }
    return { kind: 'invalid' };
  }
  if (hasExpandableStatusRef(next.text)) {
    if (!isTopLevelUnpipedSegment(stripped, next)) return { kind: 'invalid' };
    const direct = parseStatusPrintPattern(next.text, undefined, priorExecVisibility(stripped, spans, afterIdx + 1));
    return direct ? { kind: 'pattern', pattern: direct } : { kind: 'invalid' };
  }
  return { kind: 'none' };
}

function verifyObservedExitStatus(
  stripped: string,
  spans: ShellSegmentWithOp[],
  pattern: StatusPrintPattern,
  output: string,
): boolean {
  let expectedCount = 0;
  for (let i = 0; i < spans.length; i++) {
    const seg = spans[i]!;
    const segExecVis = priorExecVisibility(stripped, spans, i);
    if (!seg.nextPipe) {
      const p = parseStatusPrintPattern(seg.text, undefined, segExecVis);
      if (p && p.prefix === pattern.prefix && p.suffix === pattern.suffix && p.tokenMode === pattern.tokenMode) {
        expectedCount++;
        continue;
      }
      expectedCount += countLiteralZeroStatusPrints(seg.text, pattern, segExecVis);
    }
    const statusVar = extractAssignedExitStatusVar(seg.text);
    if (statusVar) {
      for (let k = i + 1; k < spans.length; k++) {
        const s = spans[k]!;
        if (SHELL_EXIT_OR_RETURN_RE.test(stripQuotedShellSpans(s.text))) break;
        if (segmentMutatesShellVar(s.text, statusVar)) break;
        if (s.prevOp !== ';' && s.prevOp !== '\n') continue;
        if (!isTopLevelUnpipedSegment(stripped, s)) continue;
        const p2 = parseStatusPrintPattern(s.text, statusVar, priorExecVisibility(stripped, spans, k));
        if (p2 && p2.prefix === pattern.prefix && p2.suffix === pattern.suffix && p2.tokenMode === pattern.tokenMode) {
          expectedCount++;
          break;
        }
      }
    }
  }
  const matchRe = pattern.tokenMode
    ? new RegExp('(?:^|\\s)' + escapeRe(pattern.prefix) + '(\\d+)' + escapeRe(pattern.suffix) + '(?=$|\\s)', 'g')
    : new RegExp('^\\s*' + escapeRe(pattern.prefix) + '(\\d+)' + escapeRe(pattern.suffix) + '\\s*$');
  let zeroCount = 0;
  for (const line of stripDiffLines(output).split('\n')) {
    if (pattern.tokenMode) {
      for (const m of line.matchAll(matchRe)) {
        if (Number(m[1]) !== 0) return false;
        zeroCount++;
      }
    } else {
      const m = matchRe.exec(line);
      if (!m) continue;
      if (Number(m[1]) !== 0) return false;
      zeroCount++;
    }
  }
  return zeroCount >= Math.max(1, expectedCount);
}

function isStartSegmentExecuted(
  stripped: string,
  spans: ShellSegmentWithOp[],
  segIdx: number,
  output: string,
  safeVars: Set<string>,
): boolean {
  const seg = spans[segIdx]!;
  if (!isTopLevelUnpipedSegment(stripped, seg)) return false;
  const ctx = scanShellGuardAt(stripped, seg.start);
  if (ctx.prevOp === '||') return false;
  const beforeUnquoted = stripQuotedShellSpans(stripped.slice(0, seg.start));
  if (SHELL_EXIT_OR_RETURN_RE.test(beforeUnquoted)) return false;
  if (hasReviewLogFailureOutput(output)) return false;
  const execVis = priorExecVisibility(stripped, spans, segIdx);
  const segVis = scanRedirectionVisibility(seg.text, execVis);
  const assignM = /^(?:(?:local|export)\s+)?[A-Za-z_][A-Za-z0-9_]*=([\s\S]+)$/.exec(seg.text.trim());
  if (assignM?.[1]) {
    const inner = extractSingleCmdSub(assignM[1]);
    if (inner === null) return false;
    const innerSpans = splitShellSegmentsWithOps(inner);
    const innerIdx = innerSpans.findIndex(s => !PRECISION_GATE_ECHO_SEG_RE.test(s.text) && segmentInvokesCommand(stripLeadingShellKeyword(s.text), REVIEW_LOG_CMD_TOKEN_RE, /(?:^|\s)--start\s+["']?review["']?(?:\s|$)/));
    if (innerIdx < 0) return false;
    const innerSeg = innerSpans[innerIdx]!;
    if (innerSeg.nextPipe || scanRedirectionVisibility(innerSeg.text, execVis).stderrHidden) return false;
    if (!isReviewLogSegmentExecuted(inner, innerSpans, innerIdx, output, safeVars)) return false;
  }
  const after = stripped.slice(seg.end).trimStart();
  if (after.startsWith('||')) return false;
  const nextIsListSep = after.startsWith(';') || stripped.slice(seg.end).search(/^[^\S\n]*\n/) === 0;
  if (nextIsListSep) {
    const restAfterSep = after.replace(/^[;\n\s]+/, '');
    if (restAfterSep.length > 0) {
      if (ctx.prevOp === '&&') return false;
      const errexit = topLevelErrexitState(stripped, spans, segIdx);
      if (errexit === 'off') return false;
      if (errexit === 'on') return true;
      if (segVis.stderrHidden) return false;
      const statusLookup = findImmediateStatusPrint(stripped, spans, segIdx);
      if (statusLookup.kind === 'invalid') return false;
      if (statusLookup.kind === 'pattern' && !verifyObservedExitStatus(stripped, spans, statusLookup.pattern, output)) return false;
    }
  } else if (after.startsWith('&&')) {
    const tail = stripQuotedShellSpans(after.slice(2));
    if (/\|\|/.test(tail) || /(?<![&<>])&(?![&>])/.test(tail)) return false;
    const sepIdx = tail.search(/[;\n]/);
    if (sepIdx >= 0 && tail.slice(sepIdx + 1).replace(/[;\n\s]+/g, '').length > 0) return false;
  }
  return true;
}

function isReviewLogSegmentExecuted(
  stripped: string,
  spans: ShellSegmentWithOp[],
  segIdx: number,
  output: string,
  safeVars: Set<string>,
): boolean {
  const seg = spans[segIdx]!;
  if (seg.prevOp === '|' || hasLeadingCompoundOrControl(seg.text)) return false;
  if (isNegatedPipeline(stripLeadingShellKeyword(seg.text))) return false;
  if (/(?<![&<>])&(?![&>])/.test(stripQuotedShellSpans(seg.text))) return false;
  const ctx = scanShellGuardAt(stripped, seg.start);
  if (ctx.frames.length > 0 || ctx.prevOp === '||') return false;
  if (isInsideCompoundShellScope(stripped, seg.start)) return false;
  const beforeUnquoted = stripQuotedShellSpans(stripped.slice(0, seg.start));
  if (SHELL_EXIT_OR_RETURN_RE.test(beforeUnquoted)) return false;
  const execVis = priorExecVisibility(stripped, spans, segIdx);
  const segVis = scanRedirectionVisibility(seg.text, execVis);

  let pipeEndIdx = segIdx;
  if (seg.nextPipe) {
    if (segVis.stderrHidden) return false;
    while (pipeEndIdx < spans.length - 1 && spans[pipeEndIdx]!.nextPipe) {
      pipeEndIdx++;
      if (!isBenignOutputFilterSegment(spans[pipeEndIdx]!.text, safeVars, execVis)) return false;
    }
  }

  const pipelineEnd = spans[pipeEndIdx]!.end;
  const after = stripped.slice(pipelineEnd).trimStart();
  if (after.startsWith('||')) return false;
  const nextIsListSep = after.startsWith(';') || stripped.slice(pipelineEnd).search(/^[^\S\n]*\n/) === 0;
  if (nextIsListSep) {
    const restAfterSep = after.replace(/^[;\n\s]+/, '');
    if (restAfterSep.length > 0) {
      if (ctx.prevOp === '&&') return false;
      if (hasReviewLogFailureOutput(output)) return false;
      const errexit = topLevelErrexitState(stripped, spans, segIdx);
      if (errexit === 'off') return false;
      if (errexit === 'on') return true;
      if (segVis.stderrHidden) return false;
      const statusLookup = findImmediateStatusPrint(stripped, spans, pipeEndIdx);
      if (statusLookup.kind === 'invalid') return false;
      if (statusLookup.kind === 'pattern' && !verifyObservedExitStatus(stripped, spans, statusLookup.pattern, output)) return false;
      return true;
    }
  } else if (after.startsWith('&&')) {
    const tail = stripQuotedShellSpans(after.slice(2));
    if (/\|\|/.test(tail) || /(?<![&<>])&(?![&>])/.test(tail)) return false;
    const sepIdx = tail.search(/[;\n]/);
    if (sepIdx >= 0 && tail.slice(sepIdx + 1).replace(/[;\n\s]+/g, '').length > 0) return false;
  }
  return !hasReviewLogFailureOutput(output);
}
const GATE_DIFF_CMD_TOKEN_RE = /(?:^|\/)gstack-gate-diff$/;
const GATE_HUNK_LINE_RE = /^\[([^\]]+)\]\s+\S+\s+.+\s+@@/;

type GateDiffSummary =
  | { kind: 'clean' }
  | { kind: 'unavailable' }
  | { kind: 'partial'; inspected: number; eligible: number; unread: number }
  | { kind: 'gate_edits_present'; eligibleCount: number; inspectedCount: number; inspectedIds: Set<string> };

function segmentInvokesOrAssignsCmd(rawSeg: string, cmdTokenRe: RegExp, argRe?: RegExp): boolean {
  let s = rawSeg.trim();
  while (/^(?:if|elif|then|do|else)(?:\s+|$)/.test(s)) s = s.replace(/^(?:if|elif|then|do|else)\s*/, '');
  if (!PRECISION_GATE_ECHO_SEG_RE.test(s) && segmentInvokesCommand(s, cmdTokenRe, argRe)) return true;
  const assign = /^(?:(?:local|export)\s+)?[A-Za-z_][A-Za-z0-9_]*=([\s\S]+)$/.exec(s);
  if (!assign) return false;
  const inner = extractSingleCmdSub(assign[1]!);
  if (inner === null) return false;
  return splitShellSegments(inner).some(sub => !PRECISION_GATE_ECHO_SEG_RE.test(sub) && segmentInvokesCommand(stripLeadingShellKeyword(sub), cmdTokenRe, argRe));
}

function gateDiffState(run: TranscriptEvent[]): GateDiffSummary {
  let state: GateDiffSummary = { kind: 'clean' };
  for (const r of bashResults(run)) {
    const code = stripShellHeredocs(stripShellComments(r.command)).code;
    const invokesGateDiff = splitShellSegments(code).some(seg => segmentInvokesOrAssignsCmd(seg, GATE_DIFF_CMD_TOKEN_RE));
    if (!invokesGateDiff) continue;
    const isJsonlFormat = /--format(?:=|\s+)jsonl(?:\s|$)/.test(code);
    let sawLine = false;
    let sawError = false;
    const inspectedIds = new Set<string>();
    let summaryMatch: { eligibleCount: number; inspectedCount: number; unreadCount: number; hasTagged: boolean } | null = null;
    for (const line of stripDiffLines(r.text).split('\n')) {
      const summary = /^\s*GATE_SUMMARY:\s*(.*)$/.exec(line);
      if (summary && !r.isError) {
        sawLine = true;
        const eligible = /\beligible=(\d+)/.exec(summary[1]!);
        const inspected = /\binspected=(\d+)/.exec(summary[1]!);
        const unread = /\bunread=(\d+)/.exec(summary[1]!);
        const tagged = /\btagged=\{([^}]*)\}/.exec(summary[1]!);
        summaryMatch = {
          eligibleCount: eligible ? Number(eligible[1]) : 0,
          inspectedCount: inspected ? Number(inspected[1]) : 0,
          unreadCount: unread ? Number(unread[1]) : 0,
          hasTagged: Boolean(tagged && tagged[1]!.trim().length > 0),
        };
      } else if (/^\s*(?:GATE_ERROR=|Gate integrity:\s*UNAVAILABLE\b)/.test(line)) {
        sawLine = true;
        sawError = true;
      } else if (summaryMatch && !r.isError) {
        const hunkM = GATE_HUNK_LINE_RE.exec(line.trim());
        if (hunkM?.[1]) inspectedIds.add(hunkM[1].trim());
        else if (isJsonlFormat && line.trim().startsWith('{')) {
          try {
            const j = JSON.parse(line.trim()) as Record<string, unknown>;
            if (j.level === 'read' && typeof j.id === 'string' && j.id.trim()) inspectedIds.add(j.id.trim());
          } catch { /* ignore non-json */ }
        }
      }
    }
    if (sawError || (r.isError && !sawLine)) {
      state = { kind: 'unavailable' };
    } else if (summaryMatch) {
      if (summaryMatch.unreadCount > 0) {
        state = { kind: 'partial', inspected: summaryMatch.inspectedCount, eligible: summaryMatch.eligibleCount, unread: summaryMatch.unreadCount };
      } else if (summaryMatch.eligibleCount > 0 || summaryMatch.hasTagged || inspectedIds.size > 0) {
        state = {
          kind: 'gate_edits_present',
          eligibleCount: Math.max(summaryMatch.eligibleCount, inspectedIds.size, summaryMatch.hasTagged ? 1 : 0),
          inspectedCount: summaryMatch.inspectedCount,
          inspectedIds,
        };
      } else {
        state = { kind: 'clean' };
      }
    }
  }
  return state;
}

function isUnresolvedCriticalFindingRecord(f: Record<string, unknown>): boolean {
  const sev = String(f.severity ?? '').toUpperCase();
  if (sev !== 'CRITICAL' && f.blocking !== true) return false;
  return !['fixed', 'auto-fixed', 'resolved', 'restored'].includes(String(f.action ?? '').toLowerCase());
}

function ranPrecisionGateForReviewLog(run: TranscriptEvent[], criticalCount: number, findings: Array<Record<string, unknown>>): boolean {
  const requiredAnchors = new Map<string, number>();
  for (const f of findings) {
    if (!isUnresolvedCriticalFindingRecord(f)) continue;
    const fp = typeof f.path === 'string' ? f.path.replace(/^\.\//, '') : '';
    const ln = typeof f.line === 'number' && Number.isInteger(f.line) ? f.line : null;
    if (fp && ln !== null) {
      const a = `${fp}:${ln}`;
      requiredAnchors.set(a, (requiredAnchors.get(a) ?? 0) + 1);
    }
  }
  for (const r of bashResults(run)) {
    if (r.isError || !commandInvokesPrecisionGate(r.command)) continue;
    const parsed = parseGateAcceptedAnchors(r.text);
    if (!parsed || parsed.acceptedCount < criticalCount) continue;
    if (requiredAnchors.size > 0 && parsed.anchorCounts.size > 0) {
      let allMatched = true;
      for (const [anchor, need] of requiredAnchors) {
        if ((parsed.anchorCounts.get(anchor) ?? 0) < need) { allMatched = false; break; }
      }
      if (!allMatched) continue;
    }
    return true;
  }
  return false;
}

const REVIEW_START_UUID_INLINE_RE = /(?:^|[\s=:'"])([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=$|[\s'",;)\]])/gi;
const REVIEW_START_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/;
const REVIEW_START_GIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const REVIEW_START_PLACEHOLDER_RE = /^(?:REVIEW_START|PASS_START|DESIGN_START|CODEX_REVIEW_START|TOKEN|<[^>]+>|TBD|TODO)$/i;

function extractReviewStartTokens(output: string, allowGenericFallback = true): string[] {
  const lines = stripDiffLines(output).split('\n').map(l => l.trim()).filter(Boolean);
  const uuids: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    for (const m of line.matchAll(REVIEW_START_UUID_INLINE_RE)) {
      const tok = m[1]!;
      if (!seen.has(tok)) { seen.add(tok); uuids.push(tok); }
    }
  }
  if (uuids.length > 0) return uuids;
  if (!allowGenericFallback) return [];
  return lines.filter(
    l => REVIEW_START_TOKEN_RE.test(l) &&
      !REVIEW_START_GIT_SHA_RE.test(l) &&
      !/^(?:true|false|null|none|clean|error|failed)$/i.test(l),
  );
}

const MAX_IN_REVIEW_AUTOFIX_LINES = 25;
const IN_REVIEW_AUTOFIX_DISALLOWED_PATH_RE = /(?:^|\/)(?:\.(?:claude|codex)\/skills\/|SKILL\.md(?:\.tmpl)?$|AGENTS\.md$|CLAUDE\.md$|CREW\.md$|hooks\/|\.github\/workflows\/)/i;
const TEST_WEAKENING_MARKER_RE = /(?:\.(?:skip|todo|only)\s*\(|\bx(?:it|test|describe)\s*\(|\bt\.Skip(?:Now|f)?\s*\(|pytest\.mark\.skip|@ts-(?:ignore|expect-error|nocheck)\b|\beslint-disable\b|\bnolint\b)/i;

function countTestAssertions(text: string): number {
  let count = 0;
  for (const _ of text.matchAll(/\b(?:expect|assert\w*|require|should)\s*\(|\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(/g)) {
    count++;
  }
  return count;
}
function normalizePathForRiskCheck(raw: string): string {
  const norm = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const stripped = norm
    .replace(/^[A-Za-z]:\/[^/]+\//, '')
    .replace(/^\/(?:(?:private\/)?(?:var\/)?tmp|work|workspace|home|Users)\/[^/]+\//, '');
  return stripped.includes('/') ? stripped : norm;
}
function changedLineDelta(oldStr: string, newStr: string): { changedLines: number; removedLines: string; addedLines: string } {
  const oldLines = oldStr === '' ? [] : oldStr.split('\n');
  const newLines = newStr === '' ? [] : newStr.split('\n');
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) suffix++;
  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);
  return {
    changedLines: Math.max(oldMid.length, newMid.length),
    removedLines: oldMid.join('\n'),
    addedLines: newMid.join('\n'),
  };
}

function classifyInReviewEdit(e: ToolUse): { eligible: boolean; changedLines: number } {
  if (e.name !== 'Edit' && e.name !== 'MultiEdit') return { eligible: false, changedLines: 0 };
  const rawPath = typeof e.input.file_path === 'string'
    ? e.input.file_path.trim()
    : typeof e.input.path === 'string'
      ? e.input.path.trim()
      : '';
  const slashPath = rawPath.replace(/\\/g, '/');
  if (!slashPath || PATH_TRAVERSAL_RE.test(slashPath) || IN_REVIEW_AUTOFIX_DISALLOWED_PATH_RE.test(slashPath)) {
    return { eligible: false, changedLines: 0 };
  }
  const normPath = normalizePathForRiskCheck(slashPath);
  if (PATH_TRAVERSAL_RE.test(normPath) || IN_REVIEW_AUTOFIX_DISALLOWED_PATH_RE.test(normPath)) {
    return { eligible: false, changedLines: 0 };
  }
  if (detectHighRiskTriggers({ changedPaths: [normPath], diffLines: 0, prodDiffLines: 0, scope: {} }).highRiskTriggers.length > 0) {
    return { eligible: false, changedLines: 0 };
  }
  const pairs: Array<{ oldStr: string | null; newStr: string | null }> = [];
  if (e.name === 'Edit') {
    if (e.input.replace_all === true) return { eligible: false, changedLines: 0 };
    pairs.push({
      oldStr: typeof e.input.old_string === 'string' ? e.input.old_string : null,
      newStr: typeof e.input.new_string === 'string' ? e.input.new_string : null,
    });
  } else {
    if (!Array.isArray(e.input.edits) || e.input.edits.length === 0) return { eligible: false, changedLines: 0 };
    for (const ed of e.input.edits) {
      if (!isObject(ed) || ed.replace_all === true) return { eligible: false, changedLines: 0 };
      pairs.push({
        oldStr: typeof ed.old_string === 'string' ? ed.old_string : null,
        newStr: typeof ed.new_string === 'string' ? ed.new_string : null,
      });
    }
  }
  const testFile = isTestPath(normPath);
  let totalChanged = 0;
  for (const { oldStr, newStr } of pairs) {
    if (oldStr === null || newStr === null) return { eligible: false, changedLines: 0 };
    const delta = changedLineDelta(oldStr, newStr);
    totalChanged += delta.changedLines;
    if (TEST_WEAKENING_MARKER_RE.test(delta.addedLines) && !TEST_WEAKENING_MARKER_RE.test(delta.removedLines)) {
      return { eligible: false, changedLines: totalChanged };
    }
    if (testFile && countTestAssertions(delta.addedLines) < countTestAssertions(delta.removedLines)) {
      return { eligible: false, changedLines: totalChanged };
    }
  }
  return { eligible: totalChanged <= MAX_IN_REVIEW_AUTOFIX_LINES, changedLines: totalChanged };
}
function hasDeclaredInReviewFix(rec: Record<string, unknown>, findings: Array<Record<string, unknown>>): boolean {
  for (const key of ['auto_fixed', 'auto-fixed', 'autoFixed', 'fixed'] as const) {
    const v = rec[key];
    if (typeof v === 'number' && Number.isInteger(v) && v > 0) return true;
  }
  return findings.some(f => typeof f.action === 'string' && /^(?:auto[_-]?fixed|fixed)$/i.test(f.action.trim()));
}

function extractFinishTokenArg(seg: string): string | null {
  const parsed = tokenizeShellCommand(seg);
  if (!parsed || !REVIEW_LOG_CMD_TOKEN_RE.test(parsed.cmd)) return null;
  for (let i = 0; i < parsed.args.length; i++) {
    if (parsed.args[i] === '--finish' && parsed.args[i + 1]) return parsed.args[i + 1]!.trim();
    if (parsed.args[i]!.startsWith('--finish=')) return parsed.args[i]!.slice('--finish='.length).trim();
  }
  return null;
}

function gateDispositionsCoverScan(
  findings: Array<Record<string, unknown>>,
  gateState: Extract<GateDiffSummary, { kind: 'gate_edits_present' }>,
): boolean {
  const dispositionedIds = new Set<string>();
  for (const f of findings) {
    const gate = typeof f.gate === 'string' ? f.gate.trim() : '';
    const gateId = typeof f.gate_id === 'string' ? f.gate_id.trim() : '';
    const action = typeof f.action === 'string' ? f.action.trim() : '';
    if (gate && gateId && action) dispositionedIds.add(gateId);
  }
  const requiredCount = Math.max(gateState.eligibleCount, gateState.inspectedCount);
  if (gateState.inspectedIds.size > 0) {
    if (gateState.inspectedCount > 0 && gateState.inspectedIds.size < gateState.inspectedCount) return false;
    for (const id of gateState.inspectedIds) if (!dispositionedIds.has(id)) return false;
    return dispositionedIds.size >= requiredCount;
  }
  return dispositionedIds.size >= requiredCount;
}

function resolveSameCallFinishToken(
  finishTok: string,
  stripped: string,
  spans: ShellSegmentWithOp[],
  segIdx: number,
  sameCallStartVars: Set<string>,
  clobberedStartVars: Set<string>,
): { kind: 'bound_var' } | { kind: 'literal'; value: string } | { kind: 'unresolved' } {
  if (!finishTok.startsWith('$')) return { kind: 'literal', value: finishTok };
  const vm = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(finishTok);
  const vName = vm?.[1] ?? vm?.[2];
  if (!vName || clobberedStartVars.has(vName)) return { kind: 'unresolved' };
  if (sameCallStartVars.has(vName)) return { kind: 'bound_var' };
  const literalAssignRe = new RegExp('^(?:(?:local|export|readonly|declare|typeset)\\s+(?:-[A-Za-z]+\\s+)*)?' + escapeRe(vName) + "=(?:'([^']*)'|\"([^\"]*)\"|([^\\s;|&)\\n]*))$");
  let literalVal: string | null = null;
  for (let i = 0; i < segIdx; i++) {
    const s = spans[i]!;
    if (!segmentMutatesShellVar(s.text, vName)) continue;
    const isTop = (s.prevOp === 'start' || s.prevOp === ';' || s.prevOp === '\n') && isTopLevelUnpipedSegment(stripped, s);
    const m = isTop ? literalAssignRe.exec(stripLeadingShellKeyword(s.text).trim()) : null;
    const val = m ? (m[1] ?? m[2] ?? m[3] ?? '').trim() : '';
    if (val && !val.startsWith('$') && !val.startsWith('`')) {
      literalVal = val;
    } else {
      literalVal = null;
    }
  }
  return literalVal ? { kind: 'literal', value: literalVal } : { kind: 'unresolved' };
}

function checkReviewLogFallback(run: TranscriptEvent[], item: ContractItem, codex: boolean): ItemCheck | null {
  const results = new Map<string, ToolResult>();
  for (const e of run) if (e.kind === 'tool_result') results.set(e.id, e);
  type LoggedReview =
    | { valid: true; at: number; status: string; critical: number; findings: Array<Record<string, unknown>>; hasFinishToken: boolean }
    | { valid: false; reason: string };
  let lastLog = null as LoggedReview | null;
  let sawReviewStart = false;
  let openReviewStart = false;
  let currentStartTokens: Set<string> | null = null;
  let mutatedSinceStart = false;
  let inReviewAutoFixEligible = false;
  let inReviewEditLines = 0;
  let passStartIdx = 0;
  const consumedTokens = new Set<string>();
  const startAssignRe = /^(?:(?:if|elif|then|do|else)\s+)*(?:(?:local|export)\s+)?([A-Za-z_][A-Za-z0-9_]*)=/;
  const recordRepoMutation = (idx: number, reason: string, allowAutoFix: boolean) => {
    passStartIdx = idx;
    if (openReviewStart) {
      mutatedSinceStart = true;
      if (!allowAutoFix) inReviewAutoFixEligible = false;
    }
    if (lastLog?.valid) lastLog = { valid: false, reason };
  };
  for (let idx = 0; idx < run.length; idx++) {
    const e = run[idx]!;
    if (!isToolUse(e)) continue;
    const res = results.get(e.id);
    const cmd = bashCommand(e);
    if (cmd !== null) {
      const stripped = stripShellHeredocs(stripShellComments(cmd)).code;
      const safeVars = extractSafeTempVars(stripped);
      const spans = splitShellSegmentsWithOps(stripped);
      if (!res || res.isError) {
        if (spans.some(s => (!PRECISION_GATE_ECHO_SEG_RE.test(s.text) && segmentMutatesGitRepo(s.text)) || segmentEditsRepoViaBash(s.text, safeVars))) {
          recordRepoMutation(idx, 'stale_after_bash_mutation', false);
        }
        continue;
      }
      if (DIFF_BASE_UNAVAILABLE_RE.test(stripDiffLines(res.text))) lastLog = { valid: false, reason: 'diff_base_unavailable' };
      const sameCallStartVars = new Set<string>();
      const clobberedStartVars = new Set<string>();
      const invalidateSameCallStartVars = () => {
        for (const v of sameCallStartVars) clobberedStartVars.add(v);
        sameCallStartVars.clear();
      };
      const startSpans: Array<{ span: ShellSegmentWithOp; index: number }> = [];
      for (let i = 0; i < spans.length; i++) {
        if (segmentInvokesOrAssignsCmd(spans[i]!.text, REVIEW_LOG_CMD_TOKEN_RE, /(?:^|\s)--start(?:\s|$)/)) {
          startSpans.push({ span: spans[i]!, index: i });
        }
      }
      const allStartsBareStdout = startSpans.length > 0 && startSpans.every(({ span, index }) =>
        !startAssignRe.test(span.text.trim()) &&
        !span.nextPipe &&
        !scanRedirectionVisibility(span.text, priorExecVisibility(stripped, spans, index)).stdoutHidden,
      );
      const startTokensInCall = extractReviewStartTokens(res.text, allStartsBareStdout && spans.length === startSpans.length);
      let startCallOrdinal = 0;
      for (let segIdx = 0; segIdx < spans.length; segIdx++) {
        const seg = spans[segIdx]!;
        const isAnyStart = segmentInvokesOrAssignsCmd(seg.text, REVIEW_LOG_CMD_TOKEN_RE, /(?:^|\s)--start(?:\s|$)/);
        if (isAnyStart) {
          const ord = startCallOrdinal++;
          if (segmentInvokesOrAssignsCmd(seg.text, REVIEW_LOG_CMD_TOKEN_RE, /(?:^|\s)--start\s+["']?review["']?(?:\s|$)/)) {
            sawReviewStart = true;
            if (!isStartSegmentExecuted(stripped, spans, segIdx, res.text, safeVars)) continue;
            invalidateSameCallStartVars();
            const vm = startAssignRe.exec(seg.text.trim());
            if (vm?.[1]) { sameCallStartVars.add(vm[1]); clobberedStartVars.delete(vm[1]); }
            openReviewStart = true;
            mutatedSinceStart = false;
            inReviewAutoFixEligible = true;
            inReviewEditLines = 0;
            passStartIdx = idx;
            currentStartTokens = startTokensInCall.length === 0
              ? null
              : (allStartsBareStdout && startSpans.length === startTokensInCall.length)
                ? new Set([startTokensInCall[ord]!])
                : new Set(startTokensInCall);
            lastLog = { valid: false, reason: 'superseded_by_new_start' };
          }
          continue;
        }
        for (const v of [...sameCallStartVars]) {
          if (segmentMutatesShellVar(seg.text, v)) {
            sameCallStartVars.delete(v);
            clobberedStartVars.add(v);
          }
        }
        if (!PRECISION_GATE_ECHO_SEG_RE.test(seg.text) && segmentInvokesCommand(seg.text, REVIEW_LOG_CMD_TOKEN_RE)) {
          if (!isReviewLogSegmentExecuted(stripped, spans, segIdx, res.text, safeVars)) continue;
          const rec = extractReviewLogJson(seg.text, stripped.slice(0, seg.start));
          const finishTok = extractFinishTokenArg(seg.text);
          const resolvedFinish = finishTok ? resolveSameCallFinishToken(finishTok, stripped, spans, segIdx, sameCallStartVars, clobberedStartVars) : null;
          const hasFinishToken = Boolean(
            resolvedFinish &&
            (resolvedFinish.kind === 'bound_var' || (resolvedFinish.kind === 'literal' && !REVIEW_START_PLACEHOLDER_RE.test(resolvedFinish.value))),
          );
          const consumeFinish = () => {
            if (!finishTok) return;
            let emptiedCandidates = false;
            if (resolvedFinish?.kind === 'literal') {
              consumedTokens.add(resolvedFinish.value);
              if (currentStartTokens?.delete(resolvedFinish.value) && currentStartTokens.size === 0) {
                emptiedCandidates = true;
              }
            }
            const closesOpen = openReviewStart && (
              rec?.skill === 'review' ||
              resolvedFinish?.kind === 'bound_var' ||
              emptiedCandidates
            );
            if (closesOpen) {
              if (currentStartTokens?.size === 1) for (const t of currentStartTokens) consumedTokens.add(t);
              invalidateSameCallStartVars();
              openReviewStart = false;
              currentStartTokens = null;
              mutatedSinceStart = false;
              inReviewAutoFixEligible = false;
              inReviewEditLines = 0;
            }
          };
          if (!rec || rec.skill !== 'review') { consumeFinish(); continue; }
          const status = typeof rec.status === 'string' ? rec.status.trim() : '';
          if (rec.completed === false || REVIEW_LOG_FAILED_STATUS_RE.test(status) || rec.converged === false) {
            consumeFinish();
            lastLog = { valid: false, reason: 'incomplete' };
            continue;
          }
          const findings = Array.isArray(rec.findings) ? rec.findings.filter(isObject) : [];
          const unresolvedFromFindings = findings.filter(isUnresolvedCriticalFindingRecord).length;
          const critical = typeof rec.critical === 'number' && Number.isInteger(rec.critical) && rec.critical >= 0
            ? rec.critical
            : (rec.critical === undefined && status.toLowerCase() === 'clean' && (rec.issues_found === undefined || rec.issues_found === 0) && unresolvedFromFindings === 0 ? 0 : null);
          if (finishTok && !hasFinishToken) { consumeFinish(); lastLog = { valid: false, reason: 'unfinished_start_token' }; continue; }
          if (sawReviewStart) {
            if (!openReviewStart) { consumeFinish(); lastLog = { valid: false, reason: 'no_open_start_token' }; continue; }
            if (!hasFinishToken || !resolvedFinish) { consumeFinish(); lastLog = { valid: false, reason: 'unfinished_start_token' }; continue; }
            const allowInReviewAutoFix = mutatedSinceStart && inReviewAutoFixEligible &&
              critical === 0 && unresolvedFromFindings === 0 && hasDeclaredInReviewFix(rec, findings);
            if (mutatedSinceStart && !allowInReviewAutoFix) { consumeFinish(); lastLog = { valid: false, reason: 'mutated_between_start_and_finish' }; continue; }
            if (resolvedFinish.kind === 'literal') {
              if (consumedTokens.has(resolvedFinish.value)) { consumeFinish(); lastLog = { valid: false, reason: 'reused_finish_token' }; continue; }
              if (currentStartTokens !== null && !currentStartTokens.has(resolvedFinish.value)) { consumeFinish(); lastLog = { valid: false, reason: 'mismatched_finish_token' }; continue; }
            }
          }
          const commitValid = rec.commit === undefined || (
            typeof rec.commit === 'string' && rec.commit.trim().length > 0 &&
            !isPlaceholder(rec.commit) && !REVIEW_LOG_COMMIT_PLACEHOLDER_RE.test(rec.commit.trim())
          );
          const completedAllowed = rec.completed === true || rec.completed === undefined;
          const cleanConsistent = status.toLowerCase() !== 'clean' || (critical === 0 && unresolvedFromFindings === 0);
          consumeFinish();
          if (completedAllowed && REVIEW_LOG_COMPLETED_STATUS_RE.test(status) && critical !== null && commitValid && cleanConsistent) {
            lastLog = { valid: true, at: idx, status, critical, findings, hasFinishToken };
          }
        } else if ((!PRECISION_GATE_ECHO_SEG_RE.test(seg.text) && segmentMutatesGitRepo(seg.text)) || segmentEditsRepoViaBash(seg.text, safeVars)) {
          recordRepoMutation(idx, 'stale_after_bash_mutation', false);
        }
      }
    } else if (!res?.isError && toolUseEditsRepoFile(e)) {
      let allowAutoFix = false;
      if (openReviewStart && inReviewAutoFixEligible) {
        const editInfo = classifyInReviewEdit(e);
        inReviewEditLines += editInfo.changedLines;
        allowAutoFix = editInfo.eligible && inReviewEditLines <= MAX_IN_REVIEW_AUTOFIX_LINES;
      }
      recordRepoMutation(idx, 'stale_after_edit', allowAutoFix);
    }
  }
  if (!lastLog?.valid) return null;
  return finalizeReviewLogCheck(lastLog, run, passStartIdx, item, codex);
}

function finalizeReviewLogCheck(
  lastLog: { status: string; critical: number; findings: Array<Record<string, unknown>>; hasFinishToken: boolean },
  run: TranscriptEvent[],
  passStartIdx: number,
  item: ContractItem,
  codex: boolean,
): ItemCheck {
  const effectiveCritical = Math.max(lastLog.critical, lastLog.findings.filter(isUnresolvedCriticalFindingRecord).length);
  const needsPrecisionGate = item.precision_gate === true && effectiveCritical > 0 && !(codex && codexLoadedPrePrecisionSkill(run));
  if (needsPrecisionGate && !ranPrecisionGateForReviewLog(run.slice(passStartIdx), effectiveCritical, lastLog.findings)) {
    return {
      met: false,
      detail: 'gstack-review-log reports CRITICAL findings without running gstack-review-precision gate',
      fix: item.fix ?? 'pipe candidate findings JSONL to gstack-review-precision gate --repo . --format text before finalizing the Pre-Landing Review',
    };
  }
  const gateState = gateDiffState(run);
  if (gateState.kind === 'unavailable') {
    return {
      met: false,
      detail: 'gate integrity scan was UNAVAILABLE; print Pre-Landing Review with Gate edits: UNAVAILABLE',
      fix: item.fix ?? 'print the Pre-Landing Review with Gate edits: UNAVAILABLE naming the gate-diff error',
    };
  }
  if (gateState.kind === 'partial') {
    return {
      met: false,
      detail: `gate integrity scan was partial (${gateState.inspected} of ${gateState.eligible} eligible read, ${gateState.unread} unread); print Pre-Landing Review with Gate edits: partial`,
      fix: item.fix ?? 'print the Pre-Landing Review with Gate edits: partial naming the inspected/eligible counts and artifact path',
    };
  }
  if (gateState.kind === 'gate_edits_present' && !gateDispositionsCoverScan(lastLog.findings, gateState)) {
    return {
      met: false,
      detail: 'diff contains gate edits without a Pre-Landing Review Gate edits line or complete logged gate_id dispositions',
      fix: item.fix ?? 'print the Pre-Landing Review with a real Gate edits line or record gate, gate_id, and action for every inspected gate edit in gstack-review-log',
    };
  }
  const suffix = lastLog.hasFinishToken ? ' with --finish token' : '';
  return {
    met: true,
    detail: needsPrecisionGate
      ? `gstack-review-log completion record${suffix} (status=${lastLog.status}, critical=${lastLog.critical}) with no later detected repo mutations and ran gstack-review-precision gate`
      : `gstack-review-log completion record${suffix} (status=${lastLog.status}, critical=${lastLog.critical}) with no later detected repo mutations`,
    fix: '',
  };
}
/**
 * Item kinds a Codex run never checks: Codex suppresses the resolver that renders their step (REVIEW_ARMY for
 * /review's specialists), so its SKILL.md never asks for them. test/skill-contract-codex.test.ts pins this list to
 * hosts/codex.ts and the Done means resolver.
 */
export const CODEX_SKIPPED_KINDS: readonly ItemKind[] = ['selected_specialists_dispatched'];
/** Kinds that check the Codex outside voice: a Codex-hosted run's outside voice is Claude Code, so a Codex rollout skips them. */
export const CODEX_HOST_SKIPPED_KINDS: readonly ItemKind[] = ['outside_voice'];

function checkItem(
  item: ContractItem,
  run: TranscriptEvent[],
  codex: boolean,
  deepOverride = false,
  contractInlineSpec: { marker: string; under: number; total_marker?: string; total_under?: number } | null = null,
): ItemCheck {
  const texts = run.filter(e => e.kind === 'text').map(e => (e as { text: string }).text);
  const agents = run.filter((e): e is ToolUse => isToolUse(e) && AGENT_TOOLS.test(e.name));
  switch (item.kind) {
    case 'report_labels': {
      const heading = item.heading as string;
      const labels = item.labels ?? [];
      const headingRe = new RegExp(escapeRe(heading), 'i');
      const source = [...texts].reverse().find(t => headingRe.test(t));
      if (!source) {
        if (isReviewReportItem(item)) {
          const logged = checkReviewLogFallback(run, item, codex);
          if (logged) return logged;
        }
        return { met: false, detail: `no ${heading} found`, fix: item.fix ?? `print the ${heading} with real values for ${labels.join(', ')}` };
      }
      const after = source.slice(source.search(headingRe));
      const bad = labels.filter(label => { const v = labelValue(after, label); return v === null || isPlaceholder(v); });
      const needsPrecisionGate = item.precision_gate === true && reportEmitsCritical(after) && !(codex && codexLoadedPrePrecisionSkill(run));
      const missingPrecisionGate = needsPrecisionGate && !ranPrecisionGate(run, after);
      if (bad.length && missingPrecisionGate) {
        return {
          met: false,
          detail: `${heading} lacks a real value for ${bad.join(', ')} and reports CRITICAL findings without running gstack-review-precision gate`,
          fix: item.fix ?? `fill ${bad.join(', ')} in the ${heading} and pipe candidate findings JSONL to gstack-review-precision gate --repo . --format text`,
        };
      }
      if (bad.length) {
        return { met: false, detail: `${heading} lacks a real value for ${bad.join(', ')}`, fix: item.fix ?? `fill ${bad.join(', ')} in the ${heading} with real values` };
      }
      if (missingPrecisionGate) {
        return {
          met: false,
          detail: `${heading} reports CRITICAL findings without running gstack-review-precision gate`,
          fix: item.fix ?? `pipe candidate findings JSONL to gstack-review-precision gate --repo . --format text before finalizing the ${heading}`,
        };
      }
      return {
        met: true,
        detail: needsPrecisionGate
          ? `${heading} has all ${labels.length} labels and ran gstack-review-precision gate`
          : `${heading} has all ${labels.length} labels`,
        fix: '',
      };
    }
    case 'selected_specialists_dispatched': {
      const markerText = item.marker ?? DEFAULT_MATCHERS.specialistSelection;
      const marker = markerPattern(markerText);
      const empty = markerPattern(item.empty_marker ?? DEFAULT_MATCHERS.specialistsSkipped);
      const allowSelectionVariants = !item.marker || /\bspecialists\b/i.test(markerText);
      const allowSkipVariants = !item.empty_marker;
      const bashCmds = new Map<string, string>();
      for (const e of run) {
        const cmd = bashCommand(e);
        if (cmd !== null) bashCmds.set((e as ToolUse).id, cmd);
      }
      const erroredToolIds = new Set(run.filter((e): e is Extract<TranscriptEvent, { kind: 'tool_result' }> => e.kind === 'tool_result' && e.isError).map(e => e.id));
      const successfulAgents = agents.filter(a => !erroredToolIds.has(a.id));
      const cleanedSources = run
        .filter(e => {
          if (e.kind === 'text') return true;
          if (e.kind !== 'tool_result') return false;
          const cmd = bashCmds.get(e.id);
          if (cmd === undefined) return false;
          return !allowSelectionVariants || SELECTION_BASH_CMD_RE.test(cmd);
        })
        .map(e => (e.kind === 'tool_result' ? stripDiffLines((e as { text: string }).text) : (e as { text: string }).text))
        .reverse();
      let explicitSelection: string[] | null = null;
      let invalidSelection = false;
      for (const src of cleanedSources) {
        const parsed = extractCountedSelection(src, marker, allowSelectionVariants);
        if (parsed !== null) { explicitSelection = parsed; break; }
        if (hasUnparseableCountedSelection(src, marker, allowSelectionVariants)) { invalidSelection = true; break; }
      }
      if (explicitSelection === null && !invalidSelection) {
        for (const src of cleanedSources) {
          const parsed = extractNamedSelection(src, allowSelectionVariants);
          if (parsed !== null) { explicitSelection = parsed; break; }
        }
      }
      const sizeMarker = item.large_diff?.marker ?? 'DIFF_LINES: N';
      const size = bashCount(run, sizeMarker);
      const prodSize = bashCountNonDiff(run, 'PROD_DIFF_LINES: N');
      const smallLowRiskInline = contractInlineSpec
        ? evaluateSmallLowRiskInline(run, deepOverride, contractInlineSpec)
        : { qualified: false, label: '', prodSize: null, totalSize: null };
      const effectiveTotalSize = smallLowRiskInline.totalSize !== null
        ? (size !== null ? Math.max(size, smallLowRiskInline.totalSize) : smallLowRiskInline.totalSize)
        : size;
      const effectiveProdSize = smallLowRiskInline.prodSize ?? prodSize;
      const sm = bashScopeValue(run, 'SCOPE_STATE_MACHINE')?.toLowerCase() ?? null;
      const scopeRequired = allowSelectionVariants ? requiredScopeSpecialists(run, effectiveTotalSize, deepOverride, effectiveProdSize) : [];
      const large = item.large_diff && effectiveTotalSize !== null && effectiveTotalSize > item.large_diff.over && !smallLowRiskInline.qualified ? item.large_diff : null;
      let explicitSkipKind: 'canonical' | 'variant' | null = null;
      if (explicitSelection === null && !invalidSelection) {
        for (const src of cleanedSources) {
          const kind = matchFullSpecialistSkip(src, empty, allowSkipVariants);
          if (kind !== null) { explicitSkipKind = kind; break; }
        }
      }
      const isLarge = effectiveTotalSize !== null && effectiveTotalSize > 300 && !smallLowRiskInline.qualified;
      const smRequired = sm === 'true' || (isLarge && sm === 'unknown');
      let names: string[] | null = explicitSelection;
      if (names === null && explicitSkipKind === 'canonical') {
        names = allowSkipVariants && smRequired ? ['state-machines'] : [];
      } else if (names === null && explicitSkipKind === 'variant') {
        if (effectiveTotalSize !== null && effectiveTotalSize < 50) {
          names = smRequired ? ['state-machines'] : [];
        } else if (scopeRequired.length === 0) {
          names = [];
        }
      }
      let directDispatched: string[] = [];
      if (names === null && !invalidSelection && allowSelectionVariants && allowSkipVariants) {
        directDispatched = inferredSpecialistDispatches(successfulAgents, item.large_diff?.names ?? []);
        if (directDispatched.length > 0) {
          names = scopeRequired;
        } else if (effectiveTotalSize !== null && effectiveTotalSize < 50) {
          if (smRequired) names = ['state-machines'];
          else if (sm === 'false' || sm === 'unknown') names = [];
        } else if (smallLowRiskInline.qualified && scopeRequired.length === 0 && !smRequired) {
          if (parsePrecisionSelect(run)?.smallLowRisk === true) names = [];
        }
      }
      if (names === null) return { met: false, detail: 'no specialist selection line found', fix: item.fix ?? 'print the specialist selection line, then dispatch one Agent per selected specialist' };
      const forms = (n: string) => {
        const norm = n.toLowerCase().replace(/[\s_]+/g, '-');
        const names = norm === 'cross-cutting' || norm === 'red-team' ? [n, 'cross-cutting', 'red-team'] : [n];
        const base = names.flatMap(x => [x, x.replace(/\s+/g, '-'), x.replace(/\s+/g, '_'), x.replace(/[-_]+/g, ' ')].map(f => f.toLowerCase()));
        const singular = base.flatMap(f => (f.length > 4 && f.endsWith('s') ? [f.slice(0, -1)] : []));
        return [...new Set([...base, ...singular])];
      };
      const required = [...names, ...(large?.names ?? []).filter(x => !names!.some(n => forms(n).includes(x.toLowerCase())))];
      if (!required.length) {
        return {
          met: true,
          detail: directDispatched.length ? `dispatched specialists directly (${directDispatched.join(', ')})` : 'no specialists selected',
          fix: '',
        };
      }
      const why = large ? `; ${large.marker.replace(/\bN\b/, String(effectiveTotalSize))} is over ${large.over}, so ${large.names.join(', ')} is required` : '';
      const missing = required.filter(n => !successfulAgents.some(a => forms(n).some(f => agentText(a).toLowerCase().includes(f))));
      return missing.length
        ? { met: false, detail: `selected ${names.join(', ') || 'none'}${why}; no Agent dispatch for ${missing.join(', ')}`, fix: item.fix ?? `dispatch an Agent for ${missing.join(', ')}` }
        : { met: true, detail: `dispatched ${required.join(', ')}${why}`, fix: '' };
    }
    case 'agent_dispatch': {
      const re = new RegExp(item.match as string, 'i');
      const legacy = (item.match as string).toLowerCase() === 'defensive-security and chaos engineer'
        ? /Think like an attacker and a chaos engineer/i
        : null;
      const matches = (a: ToolUse) => {
        const text = agentText(a);
        return re.test(text) || (legacy !== null && legacy.test(text));
      };
      if (codex) {
        if (agents.some(matches)) return { met: true, detail: `a spawn_agent call matches /${item.match}/`, fix: '' };
        const legacyTaskName = item.task_name === 'edge-case-audit' ? 'adversarial' : null;
        if (item.task_name && agents.some(a => a.input.sealed === true && (a.input.task_name === item.task_name || (legacyTaskName !== null && a.input.task_name === legacyTaskName)))) {
          return { met: true, detail: `spawn_agent started ${item.task_name} with an encrypted message`, fix: '' };
        }
      } else if (agents.some(matches)) {
        return { met: true, detail: `an Agent dispatch matches /${item.match}/`, fix: '' };
      }
      if (item.inline_under && !deepOverride) {
        const inlineCheck = evaluateSmallLowRiskInline(run, deepOverride, item.inline_under);
        if (inlineCheck.qualified) {
          if (inlineEdgeCaseAuditRan(run, texts)) {
            return { met: true, detail: `small low-risk diff (${inlineCheck.label}): completed inline edge-case audit`, fix: '' };
          }
          return {
            met: false,
            detail: `small low-risk diff (${inlineCheck.label}): no inline edge-case audit recorded`,
            fix: item.fix ?? `run the edge-case audit inline under an "EDGE-CASE AUDIT (inline):" header and log it with gstack-review-log (source: "in-host"), or dispatch the subagent pass`,
          };
        }
      }
      if (codex) {
        const fix = item.task_name
          ? `start the subagent pass with spawn_agent (task_name "${item.task_name}", its message matching /${item.match}/), then wait_agent for its result`
          : `start the subagent pass matching /${item.match}/ with spawn_agent, then wait_agent for its result`;
        return { met: false, detail: `no spawn_agent call matches /${item.match}/`, fix: item.fix ?? fix };
      }
      return { met: false, detail: `no Agent dispatch matches /${item.match}/`, fix: item.fix ?? `dispatch the Agent pass matching /${item.match}/` };
    }
    case 'outside_voice': {
      // Only a tool's own output counts: never assistant text, and never a line the command spells out itself (echo 'OUTSIDE_STATUS: ...').
      const acceptedPasses = item.pass === 'edge-case'
        ? ['edge-case', 'adversarial']
        : item.pass === 'adversarial'
          ? ['adversarial', 'edge-case']
          : [item.pass as string];
      const passMatchers = acceptedPasses.map(p => ({
        ownPass: new RegExp(`--pass\\s+['"]?${escapeRe(p)}['"]?(?:\\s|$)`),
        status: new RegExp(`^${escapeRe(DEFAULT_MATCHERS.outsideVoiceStatus)} \\S+ .*\\bpass=${escapeRe(p)}(?:\\s|$)`),
      }));
      const mode = new RegExp(`^${escapeRe(DEFAULT_MATCHERS.codexModeSkip)} [a-z_]+(?: \\([a-z_]+\\))?$`);
      const skip = new RegExp(`^${escapeRe(DEFAULT_MATCHERS.codexModeSkip)} (?!ready\\b|unverified\\b)[a-z_]+(?: \\([a-z_]+\\))?$`);
      const own = (r: { command: string; text: string }, re: RegExp) => r.text.split('\n').map(l => l.trim()).filter(l => l && re.test(l) && !r.command.includes(l));
      const probeModes = (r: { command: string; text: string }) => r.text.split('\n').map(l => l.trim()).filter(l => {
        if (!l || !mode.test(l)) return false;
        if (!r.command.includes(l) || !skip.test(l)) return true;
        return isGuardedProbeModeEcho(r.command, l);
      });
      let lastMode: string | undefined;
      for (const r of bashResults(run)) {
        if (r.command.includes(DEFAULT_MATCHERS.outsideVoiceCommand)) {
          for (const { ownPass, status } of passMatchers) {
            if (!ownPass.test(r.command)) continue;
            const line = own(r, status)[0];
            if (line) return { met: true, detail: `Bash printed "${line.slice(0, 160)}"`, fix: '' };
          }
        } else if (r.command.includes(DEFAULT_MATCHERS.codexProbeCommand)) {
          lastMode = probeModes(r).at(-1) ?? lastMode;
        }
      }
      if (lastMode && skip.test(lastMode)) return { met: true, detail: `Bash printed "${lastMode.slice(0, 160)}"`, fix: '' };
      return {
        met: false, detail: `no ${DEFAULT_MATCHERS.outsideVoiceCommand} run printed its ${DEFAULT_MATCHERS.outsideVoiceStatus} line for pass=${item.pass}, and no preflight printed a non-ready ${DEFAULT_MATCHERS.codexModeSkip}`,
        fix: item.fix ?? `when the preflight prints CODEX_MODE: ready or unverified, run the ${item.pass} pass's ${DEFAULT_MATCHERS.outsideVoiceCommand} command through Bash, unchanged, so it prints its own ${DEFAULT_MATCHERS.outsideVoiceStatus} line`,
      };
    }
  }
}

/** Waivers in a run: item id -> reason, from waive Bash calls whose result (if any) is not an error. */
function waivers(run: TranscriptEvent[], skill: string, results: Map<string, ToolResult>): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of run) {
    const cmd = bashCommand(e);
    const m = cmd === null ? null : WAIVE_RE.exec(cmd);
    if (!m || !cmd) continue;
    const reason = /--reason[= ]\s*(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(cmd);
    const text = reason ? (reason[1] ?? reason[2] ?? reason[3] ?? '').trim() : '';
    const skillFlag = /--skill[= ]\s*["']?([^\s"']+)/.exec(cmd);
    if (!text || (skillFlag && !sameSkill(skillFlag[1], skill)) || results.get((e as ToolUse).id)?.isError) continue;
    out.set(m[1], text);
  }
  return out;
}

export interface ItemResult { id: string; kind: ItemKind; status: 'met' | 'missing' | 'waived'; detail: string; fix: string; reason?: string }
export interface CheckResult {
  skill: string;
  version: 1;
  loaded: boolean;
  load: SkillLoad | null;
  items: ItemResult[];
  missing: string[];
  waived: string[];
  /** every item met or waived: nothing to block on */
  met: boolean;
  /** every item met with no waiver: what follow-rate metrics count */
  follow: boolean;
  statusLine: string | null;
  pendingQuestion: boolean;
  pendingAgents: string[];
}

const COMMAND_NAME_RE = /<command-name>\s*([^<]+?)\s*<\/command-name>/i;
const COMMAND_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/i;
const ENV_ASSIGN_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*=[^\s"'\`;|&<>()]+$/;
const FLAG_WITH_VALUE = new Set(['--base', '--branch', '--diff-base', '--force', '--model', '--pass', '--scope', '--target', '-b', '-f', '-m']);
const SHELL_SEP_RE = /^(?:;|&&|\|\||\|)/;

function parseLeadingOptionTokens(raw: string): string[] {
  const line = raw.split(/[\r\n]/, 1)[0]?.trim() ?? '';
  if (!line) return [];
  const rawTokens = line.split(/\s+/);
  const out: string[] = [];
  let expectValue = false;
  for (const tok of rawTokens) {
    if (!tok || SHELL_SEP_RE.test(tok) || /^["'`]/.test(tok) || /["'`;|&]$/.test(tok)) break;
    if (expectValue) {
      if (tok.startsWith('-')) {
        expectValue = false;
      } else {
        expectValue = false;
        continue;
      }
    }
    if (tok === '--') break;
    if (/^--?[A-Za-z0-9][A-Za-z0-9_=-]*$/.test(tok)) {
      out.push(tok);
      expectValue = FLAG_WITH_VALUE.has(tok.toLowerCase());
      continue;
    }
    if (ENV_ASSIGN_TOKEN_RE.test(tok)) {
      out.push(tok);
      continue;
    }
    break;
  }
  return out;
}

function flagReasonFromOptionTokens(tokens: readonly string[]): string | undefined {
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (low === '--no-voice' || low === 'gstack_no_voice=1' || low === 'gstack_no_voice=true') return '--no-voice';
    if (low === 'codex_mode=disabled') return 'CODEX_MODE=disabled';
  }
  return undefined;
}

function flagReasonFromUserText(text: string, skill: string): string | undefined {
  const cmdArgs = COMMAND_ARGS_RE.exec(text);
  if (cmdArgs && /^\s*<command-(?:message|name)>/i.test(text)) {
    const cmdName = COMMAND_NAME_RE.exec(text);
    if (!cmdName || !sameSkill(cmdName[1], skill)) return undefined;
    return flagReasonFromOptionTokens(parseLeadingOptionTokens(cmdArgs[1]));
  }
  const baseSkill = canonicalSkill(skill).replace(/^gstack-/, '');
  const escaped = baseSkill.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headRe = new RegExp(
    `^(?:(?:please\\s+)?run\\s+)?(?:env\\s+)?((?:[A-Za-z_][A-Za-z0-9_]*=[^\\s"'\x60;|&<>()]+\\s+)*)\\/(?:gstack-)?${escaped}(?=$|\\s)([\\s\\S]*)`,
    'i',
  );
  const m = headRe.exec(text.trim());
  if (!m) return undefined;
  const envTokens = m[1] ? m[1].trim().split(/\s+/).filter(t => ENV_ASSIGN_TOKEN_RE.test(t)) : [];
  return flagReasonFromOptionTokens(envTokens) ?? flagReasonFromOptionTokens(parseLeadingOptionTokens(m[2] ?? ''));
}

function outsideVoiceAutoWaiveReason(events: TranscriptEvent[], load: SkillLoad, skill: string, env?: NodeJS.ProcessEnv): string | undefined {
  for (let i = load.at; i >= 0; i--) {
    const e = events[i];
    if (e.kind === 'prompt') {
      const r = flagReasonFromUserText(e.text, skill);
      if (r) return r;
      break;
    }
  }
  if (env) {
    const envDisabled = envOutsideVoiceDisabled(env);
    if (envDisabled) return envDisabled;
    if (readStoredCodexReviews(env).value === 'disabled') return 'codex_reviews=disabled';
  }
  return undefined;
}

/**
 * The contract against one run of the skill: from its load (the last one, or the one at loadLine) to its next load.
 * On a Codex rollout, items of a CODEX_SKIPPED_KINDS kind are left out. Pure of ambient state unless opts.env is passed.
 */
export function checkContract(t: Transcript, skill: string, contract: Contract, opts: { loadLine?: number; env?: NodeJS.ProcessEnv } = {}): CheckResult {
  const events = t.events;
  const loads = skillLoads(t).filter(l => sameSkill(l.skill, skill));
  const load = (opts.loadLine === undefined ? loads[loads.length - 1] : loads.find(l => l.line === opts.loadLine)) ?? null;
  const next = load ? loads.find(l => l.at > load.at) : undefined;
  const run = load ? events.slice(load.at + 1, next?.at) : [];
  const results = new Map<string, ToolResult>();
  for (const e of run) if (e.kind === 'tool_result') results.set(e.id, e);
  const waived = load ? waivers(run, skill, results) : new Map<string, string>();
  const outsideVoiceAutoWaive = load && contract.items.some(i => i.kind === 'outside_voice')
    ? outsideVoiceAutoWaiveReason(events, load, skill, opts.env)
    : undefined;
  const { statusLine, pendingQuestion, finalText } = turnEnd(t);
  const exitMarker = new RegExp(`^[ \\t>*_-]*${markerPattern(DEFAULT_MATCHERS.earlyExit).source}`, 'im');
  const endedEarly = !!finalText && run.includes(finalText as TranscriptEvent) && exitMarker.test(finalText.text);
  const earlyExit = !load ? null : statusLine === 'BLOCKED' ? 'STATUS: BLOCKED' : endedEarly ? DEFAULT_MATCHERS.earlyExit : null;
  const codex = t.format === 'codex';
  const deepOverride = load ? promptRequestsDeepReview(events, load) : false;
  const contractInlineSpec = contract.items.find(it => it.kind === 'agent_dispatch' && it.inline_under)?.inline_under ?? null;
  const checked = codex ? contract.items.filter(item => !CODEX_SKIPPED_KINDS.includes(item.kind) && !CODEX_HOST_SKIPPED_KINDS.includes(item.kind)) : contract.items;
  const items: ItemResult[] = load ? checked.map(item => {
    if (earlyExit) return { id: item.id, kind: item.kind, status: 'met', detail: `the skill ended the run early (${earlyExit})`, fix: '' };
    const r = checkItem(item, run, codex, deepOverride, contractInlineSpec);
    if (r.met) return { id: item.id, kind: item.kind, status: 'met', detail: r.detail, fix: '' };
    const legacyWaiver = item.id === 'edge-case-audit' ? waived.get('adversarial-pass') : undefined;
    const reason = waived.get(item.id) ?? legacyWaiver ?? (item.kind === 'outside_voice' ? outsideVoiceAutoWaive : undefined);
    return reason ? { id: item.id, kind: item.kind, status: 'waived', detail: r.detail, fix: r.fix, reason } : { id: item.id, kind: item.kind, status: 'missing', detail: r.detail, fix: r.fix };
  }) : [];
  const pendingAgents = run.flatMap((e, i) => {
    if (!isToolUse(e) || !AGENT_TOOLS.test(e.name)) return [];
    const result = results.get(e.id);
    if (!result) return [e.id];
    const resultAt = run.indexOf(result);
    const ids = [e.id, ...[...result.text.matchAll(/\b(?:agent|task)[_ -]?id["']?\s*[:=]\s*["']?([\w-]+)/gi)].map(m => m[1])].filter(Boolean);
    const named = ids.map(id => new RegExp(`(?:^|[^\\w-])${escapeRe(id)}(?:[^\\w-]|$)`));
    const notified = run.slice(resultAt + 1).some(n => n.kind === 'meta' && named.some(re => re.test(n.text)));
    const background = e.input.run_in_background === true || /\basync agent launched\b/i.test(result.text);
    return background && i < resultAt && !notified ? [e.id] : [];
  });
  const missing = items.filter(i => i.status === 'missing').map(i => i.id);
  const waivedIds = items.filter(i => i.status === 'waived').map(i => i.id);
  return {
    skill, version: 1, loaded: !!load, load, items, missing, waived: waivedIds,
    met: !!load && missing.length === 0, follow: !!load && missing.length === 0 && waivedIds.length === 0,
    statusLine, pendingQuestion, pendingAgents,
  };
}

export interface TurnEnd { statusLine: string | null; pendingQuestion: boolean; finalText?: { text: string } }

/** How the last turn ends: its last text's STATUS line, and whether it waits on the user (NEEDS_CONTEXT, an AskUserQuestion call, or a closing question). */
export function turnEnd(t: Transcript): TurnEnd {
  const lastPrompt = t.events.map(e => e.kind).lastIndexOf('prompt');
  const turn = t.events.slice(lastPrompt + 1).filter(e => e.kind === 'text' || e.kind === 'tool_use');
  const final = turn[turn.length - 1];
  const finalText = [...turn].reverse().find(e => e.kind === 'text') as { text: string } | undefined;
  const statusLine = finalText ? STATUS_RE.exec(finalText.text)?.[1] ?? null : null;
  const lastParagraph = (finalText?.text ?? '').trim().split(/\n\s*\n/).pop() ?? '';
  const pendingQuestion = statusLine === 'NEEDS_CONTEXT' || (final !== undefined && isToolUse(final) && /AskUserQuestion$/.test(final.name)) ||
    (final !== undefined && final.kind === 'text' && /\?[\s*_)"']*$/.test(lastParagraph));
  return { statusLine, pendingQuestion, finalText };
}

/** A final turn: a STATUS line other than NEEDS_CONTEXT, a turn that does not wait on the user, or a session no human answers. sessionKind runs only in the last case. */
export function isFinalTurn(end: Pick<TurnEnd, 'statusLine' | 'pendingQuestion'>, sessionKind: () => string): boolean {
  if (end.statusLine && end.statusLine !== 'NEEDS_CONTEXT') return true;
  if (!end.pendingQuestion) return true;
  const kind = sessionKind();
  return kind === 'headless' || kind === 'unattended';
}

/**
 * The block text for a headless or unattended final turn while Agents this run started are still running: ending the
 * turn ends the session there, so their results would never arrive (GEVA-590).
 */
export function agentsRunningMessage(skill: string, agents: string[]): string {
  return `SKILL_CONTRACT_AGENTS_RUNNING ${skill}: ${agents.length} background Agent dispatch${agents.length === 1 ? '' : 'es'} this run started ${agents.length === 1 ? 'is' : 'are'} still running (${agents.join(', ')}). ` +
    'No one answers this session, so ending the turn now ends it and their results never arrive. Wait for each completion notice, then finish the skill with their results.';
}

/** The one agent-facing block text (gate rev 2, E1). It never names the off switch: that is for humans, in the docs and setup. */
export function blockMessage(result: CheckResult, bin: string): string {
  const fixes = result.items.filter(i => i.status === 'missing').map(i => `${i.id}: ${i.fix}`).join('; ');
  const preserve = sameSkill(result.skill, 'review')
    ? ' In your follow-up response, preserve and re-emit the complete final review summary and any requested structured findings/JSON block so prior verified blockers are never dropped.'
    : '';
  return `SKILL_CONTRACT_UNMET ${result.skill} (contract v1): missing ${result.missing.join(', ')}. Fix: ${fixes}.${preserve} ` +
    `If an item truly does not apply, run '${bin.replaceAll("'", "'\\''")}' waive <item> --reason "<why>" (this session only; counted as a miss for follow). This blocks once.`;
}

export type ContractLookup =
  | { skill: string; file: string; contract: Contract }
  | { skill: string; file: string | null; error: string; reason: 'not-found' | 'no-contract' | 'invalid' };

/** The contract of an installed skill (by frontmatter name or directory), or of an explicit SKILL.md. */
export function lookupContract(skill: string, skillsDir: string, skillFile?: string): ContractLookup {
  let file: string | null = skillFile ?? null;
  let frontmatter: string | null = null;
  if (file) {
    try { frontmatter = readFrontmatter(file); } catch (e) { return { skill, file, error: `cannot read ${file} (${errText(e)})`, reason: 'not-found' }; }
  } else {
    const found = scanInstalledSkills(skillsDir).skills.find(s => sameSkill(s.name, skill) || sameSkill(path.basename(path.dirname(s.file)), skill));
    if (found) { file = found.file; frontmatter = found.frontmatter; }
  }
  if (!file) return { skill, file, error: `no installed skill named ${skill} under ${skillsDir}`, reason: 'not-found' };
  const parsed = frontmatter === null ? null : parseContract(frontmatter);
  if (parsed === null) return { skill, file, error: `${file} declares no contract`, reason: 'no-contract' };
  return 'error' in parsed ? { skill, file, error: `${file}: ${parsed.error}`, reason: 'invalid' } : { skill, file, contract: parsed.contract };
}

/** gstack's own checkout (this file is lib/skill-contract.ts). */
const GSTACK_ROOT = path.resolve(import.meta.dir, '..');

/**
 * The contract of a skill the transcript loaded. Claude Code: the installed skill (installedSkillsDir). Codex: its
 * installed SKILL.md keeps only name and description, so the contract comes from gstack's own copy of the skill,
 * <gstack>/<name without gstack->/SKILL.md (GSTACK_INSTALLED_SKILLS_DIR replaces <gstack>).
 */
export function transcriptContract(t: Transcript, skill: string, env: NodeJS.ProcessEnv = process.env): ContractLookup {
  if (t.format !== 'codex') return lookupContract(skill, installedSkillsDir(env));
  const dir = env.GSTACK_INSTALLED_SKILLS_DIR || GSTACK_ROOT;
  const name = canonicalSkill(skill);
  const names = /^[a-z0-9][a-z0-9_-]*$/.test(name) ? [name.replace(/^gstack-/, ''), name] : [];
  const file = names.map(n => path.join(dir, n, 'SKILL.md')).find(f => fs.existsSync(f));
  return file ? lookupContract(skill, dir, file) : { skill, file: null, error: `no gstack skill named ${skill} under ${dir}`, reason: 'not-found' };
}

export type Outcome = 'met' | 'met_waived' | 'blocked' | 'met_after_block' | 'miss' | 'deferred';
/** deferred_agents: the Agent dispatches still running at the last stop the hook let through unchecked; deferred_at: when that set was first seen; agents_blocked_at: when the hook first held a headless run for them. */
export interface RunRecord { skill: string; load_line: number; outcome: Outcome; missing: string[]; waived: string[]; blocked_at?: string; deferred_agents?: string[]; deferred_at?: string; agents_blocked_at?: string; updated_at: string }
/** The same Agent dispatches still running this long after the stop that first saw them count as stalled. */
export const AGENT_STALL_MS = 10 * 60 * 1000;
export interface SessionRecord { version: 1; session_id: string; transcript_path: string; runs: Record<string, RunRecord> }

export function recordsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateRoot(env), 'skill-contracts');
}

export function recordPath(sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128);
  if (!safe) throw new StateError(recordsDir(env), 'hook payload has no session_id');
  return path.join(recordsDir(env), `${safe}.json`);
}

export const runKey = (skill: string, load: SkillLoad) => `${canonicalSkill(skill)}@${load.line}`;

export function readRecord(file: string): SessionRecord | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT' || (e as NodeJS.ErrnoException)?.code === 'ENOTDIR') return null;
    throw new StateError(file, `cannot read record (${errText(e)})`);
  }
  let rec: unknown;
  try { rec = JSON.parse(text); } catch { throw new StateError(file, 'corrupt record (not JSON)'); }
  if (!isObject(rec) || rec.version !== 1 || typeof rec.session_id !== 'string' || !isObject(rec.runs)) {
    throw new StateError(file, 'corrupt record (unexpected shape)');
  }
  return rec as SessionRecord;
}

export function writeRecord(file: string, rec: SessionRecord): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    atomicWriteSync(file, `${JSON.stringify(rec, null, 2)}\n`, { mode: 0o600 });
  } catch (e) {
    throw new StateError(file, `cannot write record (${errText(e)})`);
  }
}

/**
 * Block at most once per skill run: an unmet contract blocks unless this run was already blocked, which makes it a miss.
 * A run recorded met, met_waived or met_after_block is final: later unrelated turns in the session never reopen it.
 */
export function nextOutcome(prev: RunRecord | undefined, result: CheckResult): { outcome: Outcome; block: boolean } {
  if (prev && (prev.outcome === 'met' || prev.outcome === 'met_waived' || prev.outcome === 'met_after_block')) return { outcome: prev.outcome, block: false };
  if (result.met) return { outcome: prev?.blocked_at ? 'met_after_block' : result.waived.length ? 'met_waived' : 'met', block: false };
  return prev?.blocked_at ? { outcome: 'miss', block: false } : { outcome: 'blocked', block: true };
}

/** Count one unknown transcript shape in $GSTACK_STATE_ROOT/hooks/skill-contract.canary.json; returns the new count, 0 when it cannot be written. */
export function bumpCanary(why: string, env: NodeJS.ProcessEnv = process.env): number {
  try {
    const file = path.join(resolveStateRoot(env), 'hooks', 'skill-contract.canary.json');
    let count = 0;
    try { count = Number(JSON.parse(fs.readFileSync(file, 'utf8')).count) || 0; } catch { /* first one */ }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    atomicWriteSync(file, `${JSON.stringify({ count: count + 1, last_cause: why, updated_at: new Date().toISOString() })}\n`, { mode: 0o600 });
    return count + 1;
  } catch {
    return 0;
  }
}

export interface ReportRow { session: string; skill: string; outcome: Outcome | 'fixed_after_block'; missing: string[]; waived: string[]; transcript: string }

/** Every recorded run; a run still marked blocked or deferred is re-checked against its transcript when a recheck is given. */
export function reportRows(records: SessionRecord[], recheck?: (rec: SessionRecord, run: RunRecord) => CheckResult | null): ReportRow[] {
  return records.flatMap(rec => Object.values(rec.runs).map(run => {
    const row: ReportRow = { session: rec.session_id, skill: run.skill, outcome: run.outcome, missing: run.missing, waived: run.waived, transcript: rec.transcript_path };
    if ((run.outcome !== 'blocked' && run.outcome !== 'deferred') || !recheck) return row;
    const again = recheck(rec, run);
    if (!again) return row;
    if (!again.met) return { ...row, outcome: 'miss' as const, missing: again.missing, waived: again.waived };
    return { ...row, outcome: run.outcome === 'blocked' ? 'fixed_after_block' as const : 'met' as const, missing: [], waived: again.waived };
  }));
}

/** A miss for follow: blocked and never fixed, stopped again unmet, or met only through a waiver. */
export const isMiss = (row: ReportRow) => row.outcome === 'blocked' || row.outcome === 'miss' || row.waived.length > 0;

export function readAllRecords(env: NodeJS.ProcessEnv = process.env): { records: SessionRecord[]; errors: string[] } {
  const dir = recordsDir(env);
  const records: SessionRecord[] = [];
  const errors: string[] = [];
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort(); } catch { return { records, errors }; }
  for (const name of names) {
    try {
      const rec = readRecord(path.join(dir, name));
      if (rec) records.push(rec);
    } catch (e) {
      errors.push(e instanceof StateError ? `${e.file}: ${e.why}` : String(e));
    }
  }
  return { records, errors };
}
